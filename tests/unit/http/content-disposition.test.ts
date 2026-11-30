import { describe, expect, it } from 'vitest';
import { attachmentContentDisposition } from '@/http/content-disposition.ts';

describe('attachmentContentDisposition', () => {
  it('emits both the ASCII fallback and the UTF-8 filename', () => {
    expect(attachmentContentDisposition('attachment', 'laporan bulanan.pdf')).toBe(
      'attachment; filename="laporan bulanan.pdf"; filename*=UTF-8\'\'laporan%20bulanan.pdf',
    );
  });

  it('replaces non-ASCII characters in the fallback only', () => {
    const header = attachmentContentDisposition('attachment', 'résumé.pdf');
    expect(header).toContain('filename="r_sum_.pdf"');
    expect(header).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9.pdf");
  });

  it('strips quotes, backslashes and newlines', () => {
    const header = attachmentContentDisposition('attachment', 'a"b\\c\r\nd.pdf');
    expect(header).toContain('filename="abcd.pdf"');
  });

  it('percent-encodes the RFC 5987 attr-char exceptions', () => {
    const header = attachmentContentDisposition('attachment', "O'Connor(1)!.pdf");
    expect(header).toContain("filename*=UTF-8''O%27Connor%281%29%21.pdf");
  });

  it('replaces a lone surrogate instead of throwing', () => {
    const header = attachmentContentDisposition('attachment', 'a\uD83Db.pdf');
    expect(header).toContain('%EF%BF%BD');
  });

  it('keeps inline for images', () => {
    expect(attachmentContentDisposition('inline', 'photo.png')).toContain('inline;');
  });
});
