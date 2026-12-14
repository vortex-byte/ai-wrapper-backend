import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '@/app.ts';
import { createServices } from '@/services.ts';
import { BunPasswordHasher } from '@/auth/infrastructure/bun-password-hasher.ts';
import { DrizzleUserRepository } from '@/auth/infrastructure/drizzle-user-repository.ts';
import { loadConfig, type Config } from '@/config/index.ts';
import { closePool, getPool } from '@/db/index.ts';
import type { MemoryRateLimiter } from '@/http/infrastructure/memory-rate-limiter.ts';
import { resetDatabase } from './helpers/reset.ts';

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

async function loginAs(email: string): Promise<{ cookie: string; csrfToken: string }> {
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
  const body = (await res.json()) as { data: { csrfToken: string } };
  return { cookie: cookie ?? '', csrfToken: body.data.csrfToken };
}

function authHeaders(auth: { cookie: string; csrfToken: string }) {
  return {
    'Content-Type': 'application/json',
    Cookie: auth.cookie,
    'X-CSRF-Token': auth.csrfToken,
    Origin: ORIGIN,
  };
}

describe('skills HTTP surface (real PostgreSQL)', () => {
  beforeEach(async () => {
    await resetDatabase();
    (services.rateLimiter as MemoryRateLimiter).clear();
  });

  afterAll(async () => {
    await closePool();
  });

  it('restricts the admin surface to super_admin', async () => {
    await seedUser('user', 'user@corp.example');
    await seedUser('admin', 'admin@corp.example');

    for (const email of ['user@corp.example', 'admin@corp.example']) {
      const auth = await loginAs(email);
      const list = await app.request(
        new Request('http://localhost/api/admin/skills', {
          method: 'GET',
          headers: { Cookie: auth.cookie, Origin: ORIGIN },
        }),
      );
      expect(list.status).toBe(403);

      const create = await app.request(
        new Request('http://localhost/api/admin/skills', {
          method: 'POST',
          headers: authHeaders(auth),
          body: JSON.stringify({ slug: 'ringkasan', name: 'Ringkasan', body: 'Lima poin.' }),
        }),
      );
      expect(create.status).toBe(403);
    }
  });

  it('creates, edits, disables, and deletes a skill with audit rows', async () => {
    await seedUser('super_admin', 'root@corp.example');
    await seedUser('user', 'user@corp.example');
    const root = await loginAs('root@corp.example');
    const member = await loginAs('user@corp.example');

    const created = await app.request(
      new Request('http://localhost/api/admin/skills', {
        method: 'POST',
        headers: authHeaders(root),
        body: JSON.stringify({
          name: 'Ringkasan eksekutif',
          description: 'Ringkas jawaban panjang.',
          body: 'Ringkas dalam lima poin.',
          sortOrder: 3,
        }),
      }),
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      data: { id: string; slug: string; enabled: boolean };
    };
    expect(createdBody.data).toMatchObject({
      slug: 'ringkasan-eksekutif',
      enabled: true,
    });
    const skillId = createdBody.data.id;

    const memberList = await app.request(
      new Request('http://localhost/api/skills', {
        method: 'GET',
        headers: { Cookie: member.cookie, Origin: ORIGIN },
      }),
    );
    expect(memberList.status).toBe(200);
    const memberBody = (await memberList.json()) as {
      data: { items: Array<Record<string, unknown>> };
    };
    expect(memberBody.data.items).toEqual([
      {
        slug: 'ringkasan-eksekutif',
        name: 'Ringkasan eksekutif',
        description: 'Ringkas jawaban panjang.',
      },
    ]);

    const renamed = await app.request(
      new Request(`http://localhost/api/admin/skills/${skillId}`, {
        method: 'PATCH',
        headers: authHeaders(root),
        body: JSON.stringify({ body: 'Ringkas dalam tiga poin.' }),
      }),
    );
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { data: { body: string } }).data.body).toBe(
      'Ringkas dalam tiga poin.',
    );

    const disabled = await app.request(
      new Request(`http://localhost/api/admin/skills/${skillId}`, {
        method: 'PATCH',
        headers: authHeaders(root),
        body: JSON.stringify({ enabled: false }),
      }),
    );
    expect(disabled.status).toBe(200);
    expect(((await disabled.json()) as { data: { enabled: boolean } }).data.enabled).toBe(false);

    const hidden = await app.request(
      new Request('http://localhost/api/skills', {
        method: 'GET',
        headers: { Cookie: member.cookie, Origin: ORIGIN },
      }),
    );
    expect(((await hidden.json()) as { data: { items: unknown[] } }).data.items).toEqual([]);

    const audit = await getPool().query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE target_type = 'skill' ORDER BY created_at`,
    );
    expect(audit.rows.map((row) => row.action)).toEqual([
      'skill.create',
      'skill.update',
      'skill.update',
    ]);

    const removed = await app.request(
      new Request(`http://localhost/api/admin/skills/${skillId}`, {
        method: 'DELETE',
        headers: authHeaders(root),
      }),
    );
    expect(removed.status).toBe(200);

    const empty = await app.request(
      new Request('http://localhost/api/admin/skills', {
        method: 'GET',
        headers: { Cookie: root.cookie, Origin: ORIGIN },
      }),
    );
    expect(((await empty.json()) as { data: { items: unknown[] } }).data.items).toEqual([]);
  });

  it('generates a unique slug from the name', async () => {
    await seedUser('super_admin', 'root@corp.example');
    const root = await loginAs('root@corp.example');

    const body = { name: 'Ringkasan', body: 'Lima poin.' };
    const first = await app.request(
      new Request('http://localhost/api/admin/skills', {
        method: 'POST',
        headers: authHeaders(root),
        body: JSON.stringify(body),
      }),
    );
    expect(first.status).toBe(201);
    expect(((await first.json()) as { data: { slug: string } }).data.slug).toBe('ringkasan');

    const second = await app.request(
      new Request('http://localhost/api/admin/skills', {
        method: 'POST',
        headers: authHeaders(root),
        body: JSON.stringify(body),
      }),
    );
    expect(second.status).toBe(201);
    expect(((await second.json()) as { data: { slug: string } }).data.slug).toBe('ringkasan-2');

    const punctuated = await app.request(
      new Request('http://localhost/api/admin/skills', {
        method: 'POST',
        headers: authHeaders(root),
        body: JSON.stringify({ name: 'Format Tabel & Grafik!', body: 'Pakai tabel.' }),
      }),
    );
    expect(punctuated.status).toBe(201);
    expect(((await punctuated.json()) as { data: { slug: string } }).data.slug).toBe(
      'format-tabel-grafik',
    );
  });

  it('uses an explicit slug, rejects duplicates, and allows renaming it', async () => {
    await seedUser('super_admin', 'root@corp.example');
    const root = await loginAs('root@corp.example');

    const created = await app.request(
      new Request('http://localhost/api/admin/skills', {
        method: 'POST',
        headers: authHeaders(root),
        body: JSON.stringify({
          slug: 'format-tabel',
          name: 'Format tabel',
          body: 'Sajikan dalam tabel.',
        }),
      }),
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { data: { id: string; slug: string } };
    expect(createdBody.data.slug).toBe('format-tabel');

    const duplicate = await app.request(
      new Request('http://localhost/api/admin/skills', {
        method: 'POST',
        headers: authHeaders(root),
        body: JSON.stringify({ slug: 'format-tabel', name: 'Lain', body: 'Lain.' }),
      }),
    );
    expect(duplicate.status).toBe(409);
    expect(((await duplicate.json()) as { code: string }).code).toBe('conflict');

    const other = await app.request(
      new Request('http://localhost/api/admin/skills', {
        method: 'POST',
        headers: authHeaders(root),
        body: JSON.stringify({ slug: 'ringkasan', name: 'Ringkasan', body: 'Lima poin.' }),
      }),
    );
    expect(other.status).toBe(201);

    const invalid = await app.request(
      new Request('http://localhost/api/admin/skills', {
        method: 'POST',
        headers: authHeaders(root),
        body: JSON.stringify({ slug: 'Format Tabel', name: 'Lain', body: 'Lain.' }),
      }),
    );
    expect(invalid.status).toBe(400);

    const renamed = await app.request(
      new Request(`http://localhost/api/admin/skills/${createdBody.data.id}`, {
        method: 'PATCH',
        headers: authHeaders(root),
        body: JSON.stringify({ slug: 'format-tabel-baru' }),
      }),
    );
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { data: { slug: string } }).data.slug).toBe(
      'format-tabel-baru',
    );

    const conflict = await app.request(
      new Request(`http://localhost/api/admin/skills/${createdBody.data.id}`, {
        method: 'PATCH',
        headers: authHeaders(root),
        body: JSON.stringify({ slug: 'ringkasan' }),
      }),
    );
    expect(conflict.status).toBe(409);
  });

  it('rejects an unknown skill selection on send', async () => {
    await seedUser('user', 'user@corp.example');
    const auth = await loginAs('user@corp.example');
    const modelId = await seedFakeModel();

    const conversation = await app.request(
      new Request('http://localhost/api/conversations', {
        method: 'POST',
        headers: authHeaders(auth),
        body: JSON.stringify({ modelId }),
      }),
    );
    expect(conversation.status).toBe(201);
    const conversationId = ((await conversation.json()) as { data: { id: string } }).data.id;

    const send = await app.request(
      new Request(`http://localhost/api/conversations/${conversationId}/messages`, {
        method: 'POST',
        headers: { ...authHeaders(auth), 'Idempotency-Key': Bun.randomUUIDv7() },
        body: JSON.stringify({
          parts: [{ type: 'text', text: 'Halo' }],
          options: { skillSlugs: ['tidak-ada'] },
        }),
      }),
    );
    expect(send.status).toBe(400);
    expect(((await send.json()) as { code: string }).code).toBe('invalid_request');
  });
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
