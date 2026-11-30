import { describe, expect, it } from 'vitest';
import { normalizeGeneratedTitle } from '@/conversations/domain/title.ts';
import { MAX_TITLE_LENGTH } from '@/conversations/domain/conversation.ts';

describe('normalizeGeneratedTitle', () => {
  it('keeps a plain title', () => {
    expect(normalizeGeneratedTitle('Quarterly budget review')).toBe('Quarterly budget review');
  });

  it('collapses whitespace and newlines', () => {
    expect(normalizeGeneratedTitle('  Quarterly\n\tbudget   review  ')).toBe(
      'Quarterly budget review',
    );
  });

  it('removes wrapping quotes', () => {
    expect(normalizeGeneratedTitle('"Quarterly budget review"')).toBe('Quarterly budget review');
    expect(normalizeGeneratedTitle("'Quarterly budget review'")).toBe('Quarterly budget review');
    expect(normalizeGeneratedTitle('“Quarterly budget review”')).toBe('Quarterly budget review');
  });

  it('removes a markdown heading marker', () => {
    expect(normalizeGeneratedTitle('## Quarterly budget review')).toBe('Quarterly budget review');
  });

  it('removes a leading title label', () => {
    expect(normalizeGeneratedTitle('Title: Quarterly budget review')).toBe(
      'Quarterly budget review',
    );
  });

  it('is null for empty output', () => {
    expect(normalizeGeneratedTitle('')).toBeNull();
    expect(normalizeGeneratedTitle('   ')).toBeNull();
    expect(normalizeGeneratedTitle('""')).toBeNull();
  });

  it('truncates to the title length limit', () => {
    const title = normalizeGeneratedTitle('a'.repeat(500));
    expect(title).not.toBeNull();
    expect(title?.length).toBe(MAX_TITLE_LENGTH);
  });
});
