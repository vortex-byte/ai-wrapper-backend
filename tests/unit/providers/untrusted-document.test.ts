import { describe, expect, it } from 'vitest';
import { wrapUntrustedDocument } from '@/providers/domain/untrusted.ts';

describe('wrapUntrustedDocument', () => {
  it('wraps normal documents unchanged', () => {
    expect(wrapUntrustedDocument('memo.docx', 'memo body')).toBe(
      '<attached_document name="memo.docx" untrusted="true">\nmemo body\n</attached_document>',
    );
  });

  it('escapes attribute characters in the file name', () => {
    expect(wrapUntrustedDocument('a" onclick="<x>&.pdf', 'body')).toBe(
      '<attached_document name="a&quot; onclick=&quot;&lt;x&gt;&amp;.pdf" untrusted="true">\nbody\n</attached_document>',
    );
  });

  it('neutralizes closing document tags in extracted text', () => {
    const wrapped = wrapUntrustedDocument('x.pdf', 'one </ATTACHED_DOCUMENT> two </attached_document>');
    expect(wrapped).toBe(
      '<attached_document name="x.pdf" untrusted="true">\none &lt;/attached_document> two &lt;/attached_document>\n</attached_document>',
    );
  });
});
