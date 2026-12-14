import { describe, expect, it } from 'vitest';
import type { AuditLogRepository } from '@/audit/ports/audit-log-repository.ts';
import { createSkillService } from '@/skills/application/skill-service.ts';
import type { SkillRecord } from '@/skills/domain/skill.ts';
import type {
  CreateSkillRecord,
  SkillRepository,
  UpdateSkillRecord,
} from '@/skills/ports/skill-repository.ts';

function record(overrides: Partial<SkillRecord> = {}): SkillRecord {
  return {
    id: '0192a000-0000-7000-8000-000000000001',
    slug: 'ringkasan',
    name: 'Ringkasan',
    description: 'Ringkas jawaban.',
    body: 'Ringkas dalam lima poin.',
    enabled: true,
    sortOrder: 0,
    createdBy: '0192a000-0000-7000-8000-0000000000aa',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

class FakeRepository implements SkillRepository {
  constructor(private records: SkillRecord[] = []) {}

  async listAll(): Promise<readonly SkillRecord[]> {
    return this.records;
  }

  async listEnabled(): Promise<readonly SkillRecord[]> {
    return this.records.filter((item) => item.enabled);
  }

  async findByIds(ids: readonly string[]): Promise<readonly SkillRecord[]> {
    return this.records.filter((item) => ids.includes(item.id));
  }

  async findBySlugs(slugs: readonly string[]): Promise<readonly SkillRecord[]> {
    return this.records.filter((item) => slugs.includes(item.slug));
  }

  async create(input: CreateSkillRecord): Promise<SkillRecord> {
    const created = record({ ...input });
    this.records = [...this.records, created];
    return created;
  }

  async update(id: string, patch: UpdateSkillRecord): Promise<SkillRecord | null> {
    const index = this.records.findIndex((item) => item.id === id);
    const current = this.records[index];
    if (current === undefined) return null;
    const updated = record({
      ...current,
      ...(patch.slug !== undefined ? { slug: patch.slug } : {}),
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.body !== undefined ? { body: patch.body } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
    });
    this.records[index] = updated;
    return updated;
  }

  async remove(id: string): Promise<boolean> {
    const before = this.records.length;
    this.records = this.records.filter((item) => item.id !== id);
    return this.records.length < before;
  }
}

const audit: AuditLogRepository = { append: async () => {} };

function service(records: SkillRecord[] = []) {
  return createSkillService({
    repository: new FakeRepository(records),
    audit,
    clock: { now: () => new Date('2026-01-01T00:00:00.000Z') },
    idGen: { uuidv7: () => '0192a000-0000-7000-8000-0000000000bb' },
  });
}

describe('SkillService.resolveSelection', () => {
  it('returns the selection in request order', async () => {
    const skills = service([
      record({ id: 'a', slug: 'alpha', name: 'Alpha' }),
      record({ id: 'b', slug: 'beta', name: 'Beta' }),
    ]);
    const selected = await skills.resolveSelection(['beta', 'alpha']);
    expect(selected.map((item) => item.slug)).toEqual(['beta', 'alpha']);
  });

  it('applies nothing when no selection is given', async () => {
    expect(await service().resolveSelection(undefined)).toEqual([]);
    expect(await service().resolveSelection([])).toEqual([]);
  });

  it('rejects duplicate slugs', async () => {
    const skills = service([record()]);
    await expect(skills.resolveSelection(['ringkasan', 'ringkasan'])).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('rejects more than eight skills', async () => {
    const skills = service();
    const slugs = Array.from({ length: 9 }, (_, index) => `skill-${index}`);
    await expect(skills.resolveSelection(slugs)).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('reports unknown and disabled slugs', async () => {
    const skills = service([record({ slug: 'matioff', enabled: false })]);
    await expect(skills.resolveSelection(['hilang', 'matioff'])).rejects.toMatchObject({
      code: 'invalid_request',
      details: { unknown: ['hilang'], disabled: ['matioff'] },
    });
  });

  it('rejects a selection that exceeds the prompt budget', async () => {
    const skills = service([record({ body: 'x'.repeat(20_000) })]);
    await expect(skills.resolveSelection(['ringkasan'])).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });
});

describe('SkillService.resolveSnapshot', () => {
  it('replays the recorded order and skips deleted skills', async () => {
    const skills = service([
      record({ id: 'a', slug: 'alpha' }),
      record({ id: 'b', slug: 'beta' }),
    ]);
    const replayed = await skills.resolveSnapshot([
      { id: 'b', slug: 'beta' },
      { id: 'gone', slug: 'gone' },
      { id: 'a', slug: 'alpha' },
    ]);
    expect(replayed.map((item) => item.slug)).toEqual(['beta', 'alpha']);
  });

  it('replays a disabled skill that was active when the turn started', async () => {
    const skills = service([record({ id: 'a', enabled: false })]);
    const replayed = await skills.resolveSnapshot([{ id: 'a', slug: 'ringkasan' }]);
    expect(replayed).toHaveLength(1);
  });
});

describe('SkillService.listEnabled', () => {
  it('returns summaries without bodies or disabled rows', async () => {
    const skills = service([
      record({ id: 'a', slug: 'alpha' }),
      record({ id: 'b', slug: 'beta', enabled: false }),
    ]);
    expect(await skills.listEnabled()).toEqual([
      { slug: 'alpha', name: 'Ringkasan', description: 'Ringkas jawaban.' },
    ]);
  });
});
