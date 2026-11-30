import type { Clock } from '@/clock/index.ts';
import type { GenerationRepository } from '../ports/generation-repository.ts';

export interface CheckpointerOptions {
  readonly generationId: string;
  readonly generationRepo: GenerationRepository;
  readonly clock: Clock;
  readonly intervalMs?: number | undefined;
  readonly maxBufferBytes?: number | undefined;
  /** Do not flush fewer than this many bytes on a tick; `0` flushes every tick (the PRD policy). */
  readonly minFlushBytes?: number | undefined;
  /** Hard upper bound between flushes once anything is buffered; defaults to twice `intervalMs`. */
  readonly maxWaitMs?: number | undefined;
}

const DEFAULT_INTERVAL_MS = 1000;
const DEFAULT_MAX_BUFFER_BYTES = 2048;

/**
 * Buffers streaming text deltas and periodically flushes them with heartbeat updates.
 *
 * The flush decision is the per-stream DB cost, so it is policy-driven:
 * `bytes >= maxBufferBytes` (immediate), or `waited >= maxWaitMs`, or
 * `waited >= intervalMs && bytes >= minFlushBytes`. With `minFlushBytes = 0` (the default)
 * this is exactly "flush every interval", i.e. the documented behaviour.
 */
export class Checkpointer {
  private readonly generationId: string;
  private readonly generationRepo: GenerationRepository;
  private readonly clock: Clock;
  private readonly intervalMs: number;
  private readonly maxBufferBytes: number;
  private readonly minFlushBytes: number;
  private readonly maxWaitMs: number;

  private readonly partBuffers = new Map<string, string>();
  private bufferedBytes = 0;
  private lastEventSeq = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;
  private disposed = false;
  /** Wall-clock ms when the current buffer window opened; `null` when nothing is buffered. */
  private firstBufferedAtMs: number | null = null;

  constructor(options: CheckpointerOptions) {
    this.generationId = options.generationId;
    this.generationRepo = options.generationRepo;
    this.clock = options.clock;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    this.minFlushBytes = options.minFlushBytes ?? 0;
    this.maxWaitMs = options.maxWaitMs ?? this.intervalMs * 2;

    this.timer = setInterval(() => {
      this.maybeFlush();
    }, this.intervalMs);
  }

  append(partId: string, text: string, eventSeq: number): void {
    if (this.disposed || text.length === 0) return;

    if (this.bufferedBytes === 0) this.firstBufferedAtMs = Date.now();

    const existing = this.partBuffers.get(partId) ?? '';
    this.partBuffers.set(partId, existing + text);
    this.bufferedBytes += Buffer.byteLength(text, 'utf-8');
    this.lastEventSeq = Math.max(this.lastEventSeq, eventSeq);

    if (this.bufferedBytes >= this.maxBufferBytes) {
      void this.flush();
    }
  }

  /** Timer tick: applies the policy instead of flushing unconditionally. */
  private maybeFlush(): void {
    if (this.disposed || this.partBuffers.size === 0) {
      this.firstBufferedAtMs = null;
      return;
    }

    if (this.bufferedBytes >= this.maxBufferBytes) {
      void this.flush();
      return;
    }

    const first = this.firstBufferedAtMs;
    if (first === null) {
      this.firstBufferedAtMs = Date.now();
      return;
    }

    const waited = Date.now() - first;
    if (waited >= this.maxWaitMs) {
      void this.flush();
      return;
    }

    if (waited >= this.intervalMs && this.bufferedBytes >= this.minFlushBytes) {
      void this.flush();
    }
  }

  /** Flushes buffered text chunks and updates heartbeat timestamp. */
  flush(): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    if (this.partBuffers.size === 0) return Promise.resolve();

    const snapshot = new Map(this.partBuffers);
    this.partBuffers.clear();
    this.bufferedBytes = 0;
    this.firstBufferedAtMs = null;
    const eventSeq = this.lastEventSeq;

    const run = async (): Promise<void> => {
      for (const [partId, chunk] of snapshot.entries()) {
        try {
          await this.generationRepo.checkpointText({
            generationId: this.generationId,
            partId,
            chunk,
            lastEventSeq: eventSeq,
            heartbeatAt: this.clock.now(),
          });
        } catch {
          const current = this.partBuffers.get(partId) ?? '';
          this.partBuffers.set(partId, chunk + current);
          this.bufferedBytes += Buffer.byteLength(chunk, 'utf-8');
          if (this.firstBufferedAtMs === null) this.firstBufferedAtMs = Date.now();
        }
      }
    };

    const promise = run().finally(() => {
      if (this.inFlight === promise) this.inFlight = null;
    });
    this.inFlight = promise;
    return promise;
  }

  /** Disposes interval timer and awaits a final complete buffer flush. */
  async dispose(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }

    this.disposed = true;

    let guard = 0;
    while ((this.partBuffers.size > 0 || this.inFlight !== null) && guard < 100) {
      guard++;
      const pending = this.inFlight;
      if (pending !== null) {
        await pending;
        continue;
      }
      await this.flush();
    }
  }
}
