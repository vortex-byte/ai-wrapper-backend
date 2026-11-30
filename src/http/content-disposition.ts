function toWellFormed(value: string): string {
  return value.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD',
  );
}

function encodeExtended(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** RFC 6266 header value with an ASCII fallback plus the UTF-8 form browsers prefer. */
export function attachmentContentDisposition(
  disposition: 'inline' | 'attachment',
  name: string,
): string {
  const wellFormed = toWellFormed(name);
  const ascii = wellFormed
    .replace(/["\\]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[^\x20-\x7E]/g, '_');
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeExtended(wellFormed)}`;
}
