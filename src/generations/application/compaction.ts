import type { MessagePart, MessageWithParts } from '@/conversations/domain/conversation.ts';
import type { ConversationRepository } from '@/conversations/ports/conversation-repository.ts';
import { estimateTextTokens } from '@/estimation.ts';
import type { NormalizedMessage } from '@/providers/domain/pal.ts';

export const MIN_COMPACTION_RANGE_TOKENS = 500;
export const SUMMARY_MAX_CHARS = 20_000;
const LANGUAGE_DIRECTIVE = 'Write the summary in the same language as the conversation.';
const HISTORY_PAGE_SIZE = 200;
const MAX_HISTORY_PAGES = 100;

export async function loadHistoryForCompaction(
  conversations: ConversationRepository,
  input: {
    readonly conversationId: string;
    readonly throughSeq: number;
    readonly before?: { readonly seq: number } | null | undefined;
  },
): Promise<MessageWithParts[] | null> {
  const pages: MessageWithParts[][] = [];
  let before = input.before ?? null;
  let covered = false;
  for (let pageIndex = 0; pageIndex < MAX_HISTORY_PAGES; pageIndex += 1) {
    const page = await conversations.listMessagesWithParts({
      conversationId: input.conversationId,
      limit: HISTORY_PAGE_SIZE,
      before,
    });
    if (page.items.length === 0) {
      covered = true;
      break;
    }
    pages.push(page.items);
    const oldest = page.items[0];
    if (!page.hasMore || (oldest !== undefined && oldest.message.seq <= input.throughSeq + 1)) {
      covered = true;
      break;
    }
    before = oldest === undefined ? null : { seq: oldest.message.seq };
  }
  if (!covered) return null;
  const items = pages.reverse().flat();
  return items.filter((item) => item.message.seq > input.throughSeq);
}

export interface CompactionCheckpoint {
  readonly summary: string;
  readonly throughSeq: number;
  readonly updatedAt: Date;
}

export function compactionBufferTokens(contextWindow: number, bufferPercent: number): number {
  const percent = Math.ceil((contextWindow * bufferPercent) / 100);
  return Math.min(Math.max(16_000, percent), Math.floor(contextWindow * 0.5));
}

export function compactionTriggerTokens(contextWindow: number, bufferPercent: number): number {
  return Math.max(0, contextWindow - compactionBufferTokens(contextWindow, bufferPercent));
}

function partText(part: MessagePart): string | null {
  if (part.type === 'text') return part.textContent ?? '';
  if (part.type === 'document') {
    const extracted =
      part.textContent ??
      (typeof part.data['extractedText'] === 'string' ? part.data['extractedText'] : '');
    const name =
      typeof part.data['name'] === 'string'
        ? part.data['name']
        : typeof part.data['filename'] === 'string'
          ? part.data['filename']
          : 'document';
    return extracted.trim().length > 0 ? `[Document: ${name}]\n${extracted}` : `[Document: ${name}]`;
  }
  if (part.type === 'image') {
    const name = typeof part.data['name'] === 'string' ? part.data['name'] : 'image';
    return `[Image: ${name}]`;
  }
  if (part.type === 'generated_file') {
    const name = typeof part.data['name'] === 'string' ? part.data['name'] : 'file';
    return `[Generated file: ${name}]`;
  }
  return null;
}

export function estimateMessageTokens(item: MessageWithParts): number {
  let total = 8;
  for (const part of item.parts) {
    if (part.type === 'image') {
      total += 1000;
      continue;
    }
    if (part.type === 'generated_file') {
      total += 100;
      continue;
    }
    if (part.type === 'compaction') {
      total += estimateTextTokens(JSON.stringify(part.data['payload'] ?? ''));
      continue;
    }
    const text = partText(part);
    if (text !== null) total += estimateTextTokens(text);
  }
  return total;
}

export function estimateHistoryTokens(
  history: readonly MessageWithParts[],
  afterSeq: number | null = null,
): number {
  let total = 0;
  for (const item of history) {
    if (afterSeq !== null && item.message.seq <= afterSeq) continue;
    total += estimateMessageTokens(item);
  }
  return total;
}

export function selectCompactionRange(
  history: readonly MessageWithParts[],
  previousThroughSeq: number,
  keepTokens: number,
): { readonly range: MessageWithParts[]; readonly throughSeq: number } | null {
  const usable = history.filter(
    (item) =>
      item.message.seq > previousThroughSeq &&
      (item.message.role === 'user' || item.message.status === 'complete'),
  );
  if (usable.length < 2) return null;

  const maxKeepStart = Math.max(0, usable.length - 2);
  let keepStart = usable.length;
  let accumulated = 0;
  while (keepStart > 0 && accumulated < keepTokens) {
    keepStart -= 1;
    const item = usable[keepStart];
    if (item !== undefined) accumulated += estimateMessageTokens(item);
  }
  if (keepStart > maxKeepStart) keepStart = maxKeepStart;
  while (keepStart < usable.length && usable[keepStart]?.message.role !== 'user') keepStart += 1;
  if (keepStart <= 0 || keepStart >= usable.length) return null;

  let end = keepStart;
  while (end > 0 && usable[end - 1]?.message.role !== 'assistant') end -= 1;
  if (end <= 0) return null;

  const range = usable.slice(0, end);
  const rangeTokens = range.reduce((sum, item) => sum + estimateMessageTokens(item), 0);
  if (rangeTokens < MIN_COMPACTION_RANGE_TOKENS) return null;
  const last = range[range.length - 1];
  if (last === undefined) return null;
  return { range, throughSeq: last.message.seq };
}

function historyText(item: MessageWithParts): string {
  return item.parts
    .map((part) => partText(part))
    .filter((text): text is string => text !== null && text.trim().length > 0)
    .join('\n\n');
}

export function historyToNormalizedMessages(
  range: readonly MessageWithParts[],
): NormalizedMessage[] {
  const messages: NormalizedMessage[] = [];
  for (const item of range) {
    const text = historyText(item);
    if (text.trim().length === 0) continue;
    const last = messages[messages.length - 1];
    if (last !== undefined && last.role === item.message.role) {
      const previousText = last.parts
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('\n\n');
      messages[messages.length - 1] = {
        role: last.role,
        parts: [{ type: 'text', text: `${previousText}\n\n${text}` }],
      };
      continue;
    }
    messages.push({ role: item.message.role, parts: [{ type: 'text', text }] });
  }
  return messages;
}

export function buildTranscript(range: readonly MessageWithParts[]): string {
  return range
    .map((item) => {
      const text = historyText(item);
      if (text.trim().length === 0) return null;
      const role = item.message.role === 'user' ? 'User' : 'Assistant';
      return `${role}: ${text}`;
    })
    .filter((line): line is string => line !== null)
    .join('\n\n');
}

export function buildCompactionInstruction(
  summaryPrompt: string,
  previousSummary: string | null,
): string {
  const previous =
    previousSummary !== null && previousSummary.trim().length > 0
      ? `\n\nExisting summary to update with the new messages:\n${previousSummary.trim()}`
      : '';
  return `${summaryPrompt.trim()}${previous}\n\n${LANGUAGE_DIRECTIVE}`;
}

export function appendInstruction(
  history: readonly NormalizedMessage[],
  instruction: string,
): NormalizedMessage[] {
  const messages = [...history];
  const last = messages[messages.length - 1];
  if (last !== undefined && last.role === 'user') {
    const text = last.parts
      .map((part) => (part.type === 'text' ? part.text : ''))
      .filter((value) => value.length > 0)
      .join('\n\n');
    messages[messages.length - 1] = {
      role: 'user',
      parts: [{ type: 'text', text: `${text}\n\n${instruction}` }],
    };
    return messages;
  }
  messages.push({ role: 'user', parts: [{ type: 'text', text: instruction }] });
  return messages;
}

export function truncateSummary(summary: string): string {
  const trimmed = summary.trim();
  return trimmed.length <= SUMMARY_MAX_CHARS ? trimmed : trimmed.slice(0, SUMMARY_MAX_CHARS);
}
