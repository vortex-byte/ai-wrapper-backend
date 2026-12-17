const CLOSING_TAG_PATTERN = /<\/attached_document/gi;

function escapeAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function wrapUntrustedDocument(name: string, text: string): string {
  const safeText = text.replace(CLOSING_TAG_PATTERN, '&lt;/attached_document');
  return `<attached_document name="${escapeAttribute(name)}" untrusted="true">\n${safeText}\n</attached_document>`;
}
