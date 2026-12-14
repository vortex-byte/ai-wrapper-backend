import type { SSEEventType, SSEFrame } from './events.ts';

export interface RingBufferOptions {
  readonly maxEvents?: number;
  readonly maxBytes?: number;
}

const DEFAULT_MAX_EVENTS = 2000;
const DEFAULT_MAX_BYTES = 1024 * 1024;

/** In-memory ring buffer retaining SSE frames for reconnect replay. */
export class RingBuffer {
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly frames: SSEFrame[] = [];
  private totalBytes = 0;
  private nextSeq = 1;

  constructor(options: RingBufferOptions = {}) {
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  }

  push(event: SSEEventType, payload: unknown): SSEFrame {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const id = this.nextSeq++;
    // SSE wire bytes, rendered once. Multi-line payloads become multiple `data:` lines exactly
    // like Hono's `writeSSE`, so the raw write on the response is byte-identical.
    const dataLines = data
      .split('\n')
      .map((line) => `data: ${line}\n`)
      .join('');
    const frameContent = `id: ${id}\nevent: ${event}\n${dataLines}\n`;
    const byteLength = Buffer.byteLength(frameContent, 'utf-8');

    const frame: SSEFrame = {
      id,
      event,
      data,
      byteLength,
      serialized: frameContent,
    };

    this.frames.push(frame);
    this.totalBytes += byteLength;

    this.evictOverflow();

    return frame;
  }

  canReplay(lastEventSeq: number): boolean {
    if (this.frames.length === 0) {
      return lastEventSeq >= this.nextSeq - 1;
    }
    const oldest = this.frames[0];
    if (oldest === undefined) return true;
    return lastEventSeq >= oldest.id - 1;
  }

  replayFrom(lastEventSeq: number): readonly SSEFrame[] {
    if (lastEventSeq <= 0) {
      return [...this.frames];
    }
    return this.frames.filter((f) => f.id > lastEventSeq);
  }

  get size(): number {
    return this.frames.length;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get firstSeq(): number | null {
    return this.frames[0]?.id ?? null;
  }

  get lastSeq(): number | null {
    return this.frames[this.frames.length - 1]?.id ?? null;
  }

  get hasEvicted(): boolean {
    const first = this.firstSeq;
    return first === null ? this.nextSeq > 1 : first > 1;
  }

  getAll(): readonly SSEFrame[] {
    return [...this.frames];
  }

  /**
   * Evicts the oldest frames in one `splice`. Shifting per frame is O(n) each time; a long answer
   * that fills a 2,000-frame buffer would copy the whole array on every subsequent chunk.
   */
  private evictOverflow(): void {
    let drop = 0;
    let bytes = this.totalBytes;

    while (drop < this.frames.length) {
      const overCount = this.frames.length - drop > this.maxEvents;
      const overBytes = bytes > this.maxBytes;
      if (!overCount && !overBytes) break;

      const frame = this.frames[drop];
      if (frame === undefined) break;
      bytes -= frame.byteLength;
      drop += 1;
    }

    if (drop === 0) return;
    this.frames.splice(0, drop);
    this.totalBytes = bytes;
  }
}
