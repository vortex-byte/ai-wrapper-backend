import { MAX_TITLE_LENGTH } from './conversation.ts';

const WRAPPING_QUOTES: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['“', '”'],
  ['‘', '’'],
];

function stripWrappingQuotes(text: string): string {
  for (const [open, close] of WRAPPING_QUOTES) {
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
      return text.slice(open.length, text.length - close.length).trim();
    }
  }
  return text;
}

function stripHeadingMarker(text: string): string {
  return text.replace(/^#{1,6}\s*/, '').trim();
}

function stripTitleLabel(text: string): string {
  return text.replace(/^title\s*:\s*/i, '').trim();
}

export function normalizeGeneratedTitle(raw: string): string | null {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return null;

  const unquoted = stripWrappingQuotes(collapsed);
  const stripped = stripTitleLabel(stripHeadingMarker(unquoted));
  const title = stripped.length === 0 ? unquoted : stripped;
  if (title.length === 0) return null;

  if (title.length <= MAX_TITLE_LENGTH) return title;
  return `${title.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`;
}
