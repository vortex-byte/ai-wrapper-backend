export const DEFAULT_OUTPUT_FLOOR = 4_096;
export const LONG_FORM_FLOOR = 8_192;
export const FILE_OUTPUT_FLOOR = 16_384;
export const MAX_CONTINUATIONS = 2;

const LONG_FORM_PATTERN =
  /\b(report|document|essay|article|whitepaper|comprehensive|detailed|step[- ]by[- ]step|in depth|long[- ]form)\b/i;

const LONG_FORM_MIN_CHARS = 1_500;

export interface OutputIntentInput {
  readonly fileOutput: boolean;
  readonly hasDocument: boolean;
  readonly latestText: string;
}

export function outputFloor(input: OutputIntentInput): number {
  if (input.fileOutput) return FILE_OUTPUT_FLOOR;
  if (input.hasDocument) return LONG_FORM_FLOOR;
  if (isLongForm(input.latestText)) return LONG_FORM_FLOOR;
  return DEFAULT_OUTPUT_FLOOR;
}

function isLongForm(text: string): boolean {
  return text.length >= LONG_FORM_MIN_CHARS || LONG_FORM_PATTERN.test(text);
}
