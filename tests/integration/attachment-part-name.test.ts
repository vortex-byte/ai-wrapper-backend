import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, getPool } from '@/db/index.ts';
import { DrizzleConversationRepository } from '@/conversations/infrastructure/drizzle-conversation-repository.ts';
import { resetDatabase } from './helpers/reset.ts';

interface Seeded {
  readonly userId: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly partId: string;
}

async function seedGeneratedPart(): Promise<Seeded> {
  const pool = getPool();
  const userId = Bun.randomUUIDv7();
  await pool.query(
    `INSERT INTO users (id, email, display_name, password_hash, role, status, must_change_password)
     VALUES ($1, $2, 'name test', 'x', 'user', 'active', false)`,
    [userId, `name-${userId}@test.example`],
  );
  const providerId = Bun.randomUUIDv7();
  await pool.query(
    `INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status)
     VALUES ($1, $2, 'OpenAI', 'openai', 'OPENAI_API_KEY', 'active')`,
    [providerId, `p-${providerId}`],
  );
  const modelId = Bun.randomUUIDv7();
  await pool.query(
    `INSERT INTO ai_models (id, provider_id, api_model_id, display_name, status,
                            capabilities, context_window, max_output_tokens, default_max_output_tokens)
     VALUES ($1, $2, 'gpt-4o', 'GPT-4o', 'active',
             '{"schemaVersion":1,"streaming":true,"vision":true,"documents":{"pdf":true},"imageGeneration":null,"documentGeneration":false,"systemPrompt":true,"tools":false,"contextWindow":128000,"maxOutputTokens":4096}',
             128000, 4096, 2048)`,
    [modelId, providerId],
  );
  const conversationId = Bun.randomUUIDv7();
  await pool.query(
    `INSERT INTO conversations (id, user_id, model_id, title) VALUES ($1, $2, $3, 'name test')`,
    [conversationId, userId, modelId],
  );
  const messageId = Bun.randomUUIDv7();
  await pool.query(
    `INSERT INTO messages (id, conversation_id, seq, role, status)
     VALUES ($1, $2, 1, 'assistant', 'streaming')`,
    [messageId, conversationId],
  );
  const partId = Bun.randomUUIDv7();
  await pool.query(
    `INSERT INTO message_parts (id, message_id, position, type, status, data)
     VALUES ($1, $2, 0, 'generated_file', 'streaming', '{}')`,
    [partId, messageId],
  );
  return { userId, conversationId, messageId, partId };
}

async function insertAttachment(seeded: Seeded): Promise<string> {
  const id = Bun.randomUUIDv7();
  await getPool().query(
    `INSERT INTO attachments (id, owner_user_id, conversation_id, message_id, origin, kind,
                              display_name, download_name, detected_mime, size_bytes, sha256,
                              storage_provider, storage_key, status, expires_at)
     VALUES ($1, $2, $3, $4, 'generated', 'document', $5, $6, 'text/plain', 1, $7,
             'local', $8, 'ready', now() + interval '1 day')`,
    [
      id,
      seeded.userId,
      seeded.conversationId,
      seeded.messageId,
      `generated-${id}`,
      'sales_quotation_vs_sales_order.md',
      'a'.repeat(64),
      `files/generated/2026-11/${id}`,
    ],
  );
  return id;
}

describe('attachPartFile name', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await closePool();
  });

  it('merges the resolved download name into the part data', async () => {
    const seeded = await seedGeneratedPart();
    const attachmentId = await insertAttachment(seeded);
    const repository = new DrizzleConversationRepository();

    await repository.attachPartFile(
      seeded.partId,
      attachmentId,
      'sales_quotation_vs_sales_order.md',
    );

    const row = await getPool().query<{
      file_id: string;
      status: string;
      data: { name?: string };
    }>(`SELECT file_id, status, data FROM message_parts WHERE id = $1`, [seeded.partId]);

    expect(row.rows[0]).toMatchObject({
      file_id: attachmentId,
      status: 'complete',
      data: { name: 'sales_quotation_vs_sales_order.md' },
    });
  });
});
