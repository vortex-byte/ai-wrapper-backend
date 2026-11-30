import { sanitizeDisplayName } from '@/attachments/domain/attachment.ts';

const PLACEHOLDER_NAMES = new Set(['generated-file', 'file']);

const KNOWN_EXTENSIONS = new Set([
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'csv',
  'txt',
  'md',
  'rtf',
  'odt',
  'ods',
  'odp',
  'epub',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
]);

const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  'application/pdf': '.pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/rtf': '.rtf',
  'application/epub+zip': '.epub',
  'text/csv': '.csv',
  'text/markdown': '.md',
  'text/plain': '.txt',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

export interface GeneratedFilenameInput {
  readonly artifactFilename?: string | undefined;
  readonly eventFilename?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly now: Date;
}

export function isPlaceholderName(name: string | undefined): boolean {
  if (name === undefined) return true;
  const trimmed = name.trim();
  return trimmed.length === 0 || PLACEHOLDER_NAMES.has(trimmed.toLowerCase());
}

function baseName(raw: string): string {
  const segments = raw.split(/[/\\]/);
  return segments[segments.length - 1] ?? '';
}

function extensionOf(name: string): string | undefined {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return undefined;
  return name.slice(dot + 1).toLowerCase();
}

function extensionForMime(mimeType: string | undefined): string | undefined {
  if (mimeType === undefined) return undefined;
  const normalized = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return EXTENSION_BY_MIME[normalized];
}

function fallbackBase(now: Date): string {
  const iso = now.toISOString();
  const date = iso.slice(0, 10);
  const time = iso.slice(11, 19).replace(/:/g, '');
  return `generated-${date}-${time}`;
}

function chooseBase(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const base = baseName(raw);
  if (isPlaceholderName(base)) return undefined;
  const sanitized = sanitizeDisplayName(base);
  return sanitized === 'file' ? undefined : sanitized;
}

export function resolveGeneratedFilename(input: GeneratedFilenameInput): string {
  const candidate =
    chooseBase(input.artifactFilename) ??
    chooseBase(input.eventFilename) ??
    sanitizeDisplayName(fallbackBase(input.now));

  const extension = extensionOf(candidate);
  if (extension !== undefined && KNOWN_EXTENSIONS.has(extension)) return candidate;
  const inferred = extensionForMime(input.mimeType);
  return inferred === undefined ? candidate : `${candidate}${inferred}`;
}
