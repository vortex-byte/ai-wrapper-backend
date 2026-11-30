import { describe, expect, it } from 'vitest';
import { isPlaceholderName, resolveGeneratedFilename } from '@/artifactsink/filename.ts';

const now = new Date('2026-06-01T00:00:00Z');

describe('isPlaceholderName', () => {
  it('treats the generic and empty names as placeholders', () => {
    expect(isPlaceholderName('generated-file')).toBe(true);
    expect(isPlaceholderName('file')).toBe(true);
    expect(isPlaceholderName('')).toBe(true);
    expect(isPlaceholderName(undefined)).toBe(true);
    expect(isPlaceholderName('report.pdf')).toBe(false);
  });
});

describe('resolveGeneratedFilename', () => {
  it('prefers the provider artifact filename', () => {
    expect(
      resolveGeneratedFilename({
        artifactFilename: 'report.pdf',
        eventFilename: 'generated-file',
        mimeType: 'application/pdf',
        now,
      }),
    ).toBe('report.pdf');
  });

  it('uses the event filename when the provider has none', () => {
    expect(
      resolveGeneratedFilename({
        eventFilename: 'sales_quotation_vs_sales_order.md',
        mimeType: 'text/plain',
        now,
      }),
    ).toBe('sales_quotation_vs_sales_order.md');
  });

  it('ignores an empty basename and falls back to the event name', () => {
    expect(
      resolveGeneratedFilename({
        artifactFilename: 'dir/',
        eventFilename: 'sales.md',
        mimeType: 'text/plain',
        now,
      }),
    ).toBe('sales.md');
    expect(
      resolveGeneratedFilename({
        artifactFilename: '//',
        eventFilename: 'sales.md',
        mimeType: 'text/plain',
        now,
      }),
    ).toBe('sales.md');
  });

  it('takes the basename and strips traversal fragments', () => {
    expect(resolveGeneratedFilename({ artifactFilename: '/tmp/../etc/report.pdf', now })).toBe(
      'report.pdf',
    );
    expect(resolveGeneratedFilename({ artifactFilename: '..\\..\\report.pdf', now })).toBe(
      'report.pdf',
    );
  });

  it('appends a known extension derived from the mime type', () => {
    expect(
      resolveGeneratedFilename({ artifactFilename: 'report', mimeType: 'application/pdf', now }),
    ).toBe('report.pdf');
    expect(
      resolveGeneratedFilename({ artifactFilename: 'notes', mimeType: 'text/markdown', now }),
    ).toBe('notes.md');
    expect(
      resolveGeneratedFilename({ artifactFilename: 'v1.2', mimeType: 'application/pdf', now }),
    ).toBe('v1.2.pdf');
  });

  it('keeps an existing extension even when the mime type is generic', () => {
    expect(
      resolveGeneratedFilename({
        artifactFilename: 'sales_quotation_vs_sales_order.md',
        mimeType: 'text/plain',
        now,
      }),
    ).toBe('sales_quotation_vs_sales_order.md');
  });

  it('leaves an unknown extension alone when the mime type is unknown', () => {
    expect(resolveGeneratedFilename({ artifactFilename: 'report', mimeType: undefined, now })).toBe(
      'report',
    );
  });

  it('falls back to a timestamped name when both sources are placeholders or all symbols', () => {
    expect(
      resolveGeneratedFilename({
        artifactFilename: 'generated-file',
        eventFilename: 'generated-file',
        mimeType: 'application/pdf',
        now,
      }),
    ).toBe('generated-2026-06-01-000000.pdf');
    expect(
      resolveGeneratedFilename({
        artifactFilename: '\u{1F389}',
        mimeType: 'application/pdf',
        now,
      }),
    ).toBe('generated-2026-06-01-000000.pdf');
  });

  it('strips control and bidi characters', () => {
    expect(resolveGeneratedFilename({ artifactFilename: 're\u0000po\u202Ert.pdf', now })).toBe(
      'report.pdf',
    );
  });
});
