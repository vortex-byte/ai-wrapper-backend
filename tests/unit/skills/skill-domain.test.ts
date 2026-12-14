import { describe, expect, it } from 'vitest';
import {
  parseSkillRefs,
  renderSkillPrompt,
  SKILL_SLUG_PATTERN,
  SkillSlugSchema,
  skillRefs,
  slugifySkillName,
  type SkillRecord,
} from '@/skills/domain/skill.ts';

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

describe('skill domain', () => {
  it('renders one delimited block per skill in the given order', () => {
    const prompt = renderSkillPrompt([
      { slug: 'ringkasan', body: 'Lima poin.' },
      { slug: 'tabel', body: 'Selalu pakai tabel.' },
    ]);
    expect(prompt).toBe(
      '<skill name="ringkasan">\nLima poin.\n</skill>\n\n<skill name="tabel">\nSelalu pakai tabel.\n</skill>',
    );
  });

  it('returns undefined when nothing is selected', () => {
    expect(renderSkillPrompt([])).toBeUndefined();
  });

  it('snapshots only the identity fields needed for replay', () => {
    expect(skillRefs([record({ name: 'Renamed' })])).toEqual([
      { id: '0192a000-0000-7000-8000-000000000001', slug: 'ringkasan' },
    ]);
  });

  it('accepts legacy snapshot entries that still carry a version', () => {
    expect(
      parseSkillRefs([
        { id: 'a', slug: 'one', version: 1 },
        { id: 'b', slug: 'two' },
        { id: 3, slug: 'three', version: 1 },
        null,
        'nope',
      ]),
    ).toEqual([
      { id: 'a', slug: 'one' },
      { id: 'b', slug: 'two' },
    ]);
    expect(parseSkillRefs(undefined)).toEqual([]);
    expect(parseSkillRefs({})).toEqual([]);
  });

  it('accepts portable kebab-case slugs only', () => {
    expect(SkillSlugSchema.parse('ringkasan-eksekutif')).toBe('ringkasan-eksekutif');
    for (const value of ['Ringkasan', 'ringkasan_eksekutif', '-lead', 'trail-', 'a--b']) {
      expect(SKILL_SLUG_PATTERN.test(value)).toBe(false);
      expect(SkillSlugSchema.safeParse(value).success).toBe(false);
    }
  });

  it('derives a portable slug from the display name', () => {
    expect(slugifySkillName('Ringkasan eksekutif')).toBe('ringkasan-eksekutif');
    expect(slugifySkillName('Format Tabel & Grafik!')).toBe('format-tabel-grafik');
    expect(slugifySkillName('  Analisis   SWOT  ')).toBe('analisis-swot');
    expect(slugifySkillName('Ringkasan Éksekutif')).toBe('ringkasan-eksekutif');
    expect(slugifySkillName('!!!')).toBe('skill');
    expect(slugifySkillName('x'.repeat(100))).toHaveLength(56);
  });
});
