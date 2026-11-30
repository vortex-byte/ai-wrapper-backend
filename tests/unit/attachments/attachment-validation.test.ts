import { describe, expect, it } from 'vitest';
import {
  FILE_LIMITS,
  detectUploadKind,
  inspectPdf,
  inspectZip,
  isAnimatedGif,
  probeImageDimensions,
  sanitizeDisplayName,
  validateUpload,
  AttachmentValidationError,
} from '@/attachments/domain/attachment.ts';

const pngHeader = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function pngBytes(width: number, height: number, totalLength = 100): Uint8Array {
  const bytes = new Uint8Array(totalLength);
  bytes.set(pngHeader, 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

describe('detectUploadKind', () => {
  it('detects images by magic bytes, not extension', () => {
    expect(detectUploadKind(pngBytes(10, 10))).toBe('png');
    expect(detectUploadKind(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
    expect(detectUploadKind(gif)).toBe('gif');
  });

  it('detects PDF and OOXML containers', () => {
    expect(detectUploadKind(new TextEncoder().encode('%PDF-1.7 ...'))).toBe('pdf');
  });

  it('returns null for unknown binary and empty inputs', () => {
    expect(detectUploadKind(new Uint8Array([0x00, 0x01, 0x02, 0x03]))).toBeNull();
    expect(detectUploadKind(new Uint8Array(0))).toBeNull();
  });

  it('detects utf-8 text and csv', () => {
    expect(detectUploadKind(new TextEncoder().encode('hello world\nsecond line'))).toBe('text');
    expect(detectUploadKind(new TextEncoder().encode('a,b,c\n1,2,3\n'))).toBe('csv');
  });
});

describe('sanitizeDisplayName', () => {
  it('keeps only letters, numbers, dot, dash, underscore and brackets', () => {
    expect(sanitizeDisplayName('../../etc/passwd')).toBe('etc_passwd');
    expect(sanitizeDisplayName('..\\..\\windows\\system32')).toBe('windows_system32');
    expect(sanitizeDisplayName('report\u202Exe.pdf')).toBe('reportxe.pdf');
    expect(sanitizeDisplayName('a\u0000b\u0007c')).toBe('abc');
    expect(sanitizeDisplayName('report(1).pdf')).toBe('report(1).pdf');
    expect(sanitizeDisplayName("O'Connor.pdf")).toBe('O_Connor.pdf');
    expect(sanitizeDisplayName('laporan bulanan.pdf')).toBe('laporan_bulanan.pdf');
  });

  it('removes emoji and other symbols', () => {
    expect(sanitizeDisplayName('report \u{1F389} final.pdf')).toBe('report_final.pdf');
    expect(sanitizeDisplayName('\u{1F389}')).toBe('file');
    expect(sanitizeDisplayName('a\u{1F600}b.pdf')).toBe('a_b.pdf');
  });

  it('never leaves a traversal fragment or a hidden-file prefix', () => {
    expect(sanitizeDisplayName('..')).toBe('file');
    expect(sanitizeDisplayName('.hidden.pdf')).toBe('hidden.pdf');
    expect(sanitizeDisplayName('archive..pdf')).toBe('archive.pdf');
  });

  it('falls back to "file" for empty names and caps length by code points', () => {
    expect(sanitizeDisplayName('   ')).toBe('file');
    expect(sanitizeDisplayName('x'.repeat(500))).toHaveLength(120);

    const emojiBoundary = `${'a'.repeat(119)}\u{1F600}.md`;
    const truncated = sanitizeDisplayName(emojiBoundary);
    expect(truncated).toHaveLength(120);
    expect(truncated.endsWith('.md')).toBe(true);
  });

  it('replaces a lone surrogate instead of splitting a pair', () => {
    expect(sanitizeDisplayName('a\uD83Db.pdf')).toBe('a_b.pdf');
    expect(sanitizeDisplayName('\uD83D')).toBe('file');
  });
});

describe('probeImageDimensions', () => {
  it('reads PNG IHDR dimensions', () => {
    expect(probeImageDimensions('png', pngBytes(1920, 1080))).toEqual({
      width: 1920,
      height: 1080,
    });
  });

  it('returns null for truncated headers', () => {
    expect(probeImageDimensions('png', new Uint8Array(10))).toBeNull();
  });
});

describe('isAnimatedGif', () => {
  it('flags multiple image separators', () => {
    const single = new TextEncoder().encode('GIF89a\x00\x2cframe');
    expect(isAnimatedGif(single)).toBe(false);
    const multi = new TextEncoder().encode('GIF89a\x00\x2ca\x00\x2cb');
    expect(isAnimatedGif(multi)).toBe(true);
  });
});

describe('inspectZip / OOXML guards', () => {
  it('returns null for non-zip bytes', () => {
    expect(inspectZip(pngBytes(1, 1))).toBeNull();
  });
});

describe('inspectPdf', () => {
  it('flags encrypted and JS-bearing PDFs', () => {
    const encrypted = inspectPdf(new TextEncoder().encode('%PDF-1.4 /Encrypt /Filter /Standard'));
    expect(encrypted.encrypted).toBe(true);
    const js = inspectPdf(new TextEncoder().encode('%PDF-1.4 /JavaScript'));
    expect(js.hasJavascript).toBe(true);
  });
});

describe('validateUpload', () => {
  it('accepts a well-formed small PNG and reports dimensions', () => {
    const result = validateUpload({
      kind: 'png',
      bytes: pngBytes(64, 64),
      declaredMime: 'image/png',
    });
    expect(result.detectedMime).toBe('image/png');
    expect(result.width).toBe(64);
    expect(result.height).toBe(64);
  });

  it('rejects pixel bombs over the dimension cap', () => {
    expect(() =>
      validateUpload({
        kind: 'png',
        bytes: pngBytes(FILE_LIMITS.maxImageDimension + 1, 10),
        declaredMime: null,
      }),
    ).toThrowError(AttachmentValidationError);
  });

  it('rejects empty and oversized uploads', () => {
    expect(() =>
      validateUpload({ kind: 'png', bytes: new Uint8Array(0), declaredMime: null }),
    ).toThrowError(AttachmentValidationError);
    expect(() =>
      validateUpload({
        kind: 'text',
        bytes: new Uint8Array(FILE_LIMITS.perType.text + 1).fill(0x61),
        declaredMime: null,
      }),
    ).toThrowError(AttachmentValidationError);
  });

  it('rejects declared MIME type that contradicts detected kind', () => {
    expect(() =>
      validateUpload({
        kind: 'png',
        bytes: pngBytes(64, 64),
        declaredMime: 'application/pdf',
      }),
    ).toThrowError(/does not match detected content type/);
  });

  it('allows compatible or generic application/octet-stream declared MIME', () => {
    const res1 = validateUpload({
      kind: 'png',
      bytes: pngBytes(64, 64),
      declaredMime: 'application/octet-stream',
    });
    expect(res1.detectedMime).toBe('image/png');

    const res2 = validateUpload({
      kind: 'text',
      bytes: new TextEncoder().encode('hello world'),
      declaredMime: 'text/plain; charset=utf-8',
    });
    expect(res2.detectedMime).toBe('text/plain');
  });

  it('rejects animated GIF uploads', () => {
    const multi = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x0a, 0x00, 0x0a, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x2c,
    ]);
    expect(() =>
      validateUpload({
        kind: 'gif',
        bytes: multi,
        declaredMime: 'image/gif',
      }),
    ).toThrowError(/Animated images are not supported/);
  });
});
