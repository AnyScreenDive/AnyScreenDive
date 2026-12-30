/** Byte-offset incremental `events.jsonl` reader safe across UTF-8 splits, partial lines, and truncation. */

import { open, type FileHandle } from "node:fs/promises";

export type SkydiveRawEvent = Record<string, unknown>;

export interface EventsJsonlTailerOptions {
  readonly filePath: string;
  readonly pollIntervalMs?: number;
  readonly onEvent?: (event: SkydiveRawEvent) => void;
  readonly onBatch?: (events: readonly SkydiveRawEvent[]) => void;
  readonly onMalformedLine?: (line: string, error: unknown) => void;
}

function asRec(value: unknown): SkydiveRawEvent | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as SkydiveRawEvent)
    : null;
}

function stripCR(buf: Buffer): Buffer {
  return buf.length > 0 && buf[buf.length - 1] === 0x0d ? buf.subarray(0, buf.length - 1) : buf;
}

export class EventsJsonlTailer {
  readonly filePath: string;
  private readonly pollMs: number;
  private readonly onEvent?: (event: SkydiveRawEvent) => void;
  private readonly onBatch?: (events: readonly SkydiveRawEvent[]) => void;
  private readonly onMalformed?: (line: string, error: unknown) => void;
  private offset = 0;
  private remainder: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private totalRead = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private draining: Promise<SkydiveRawEvent[]> | null = null;

  constructor(opts: EventsJsonlTailerOptions) {
    this.filePath = opts.filePath;
    this.pollMs = Math.max(10, opts.pollIntervalMs ?? 100);
    this.onEvent = opts.onEvent;
    this.onBatch = opts.onBatch;
    this.onMalformed = opts.onMalformedLine;
  }

  get currentOffset(): number {
    return this.offset;
  }

  get bytesReadTotal(): number {
    return this.totalRead;
  }

  get isRunning(): boolean {
    return this.running;
  }

  reset(): void {
    this.offset = 0;
    this.remainder = Buffer.alloc(0);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  async stop(opts: { flushRemainder?: boolean } = {}): Promise<SkydiveRawEvent[]> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.draining) await this.draining;
    return this.drain({ flushRemainder: opts.flushRemainder ?? true });
  }

  drain(opts: { readonly flushRemainder?: boolean } = {}): Promise<SkydiveRawEvent[]> {
    const flush = Boolean(opts.flushRemainder);
    if (this.draining) {
      return this.draining.then(() => this.drainOnce(flush), () => this.drainOnce(flush));
    }
    const run = this.drainOnce(flush).finally(() => {
      if (this.draining === run) this.draining = null;
    });
    this.draining = run;
    return run;
  }

  private schedule(ms: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.running) return;
      void this.drain({ flushRemainder: false }).finally(() => {
        if (this.running) this.schedule(this.pollMs);
      });
    }, ms);
    this.timer.unref?.();
  }

  private async drainOnce(flush: boolean): Promise<SkydiveRawEvent[]> {
    const rawLines: Buffer[] = [];
    let fh: FileHandle | null = null;
    try {
      fh = await open(this.filePath, "r");
      const { size } = await fh.stat();
      if (size < this.offset) this.reset();
      if (size > this.offset) {
        const len = size - this.offset;
        const buf = Buffer.allocUnsafe(len);
        let got = 0;
        while (got < len) {
          const { bytesRead } = await fh.read(buf, got, len - got, this.offset + got);
          if (bytesRead <= 0) break;
          got += bytesRead;
        }
        if (got > 0) {
          this.offset += got;
          this.totalRead += got;
          const all = this.remainder.length
            ? Buffer.concat([this.remainder, buf.subarray(0, got)])
            : buf.subarray(0, got);
          let start = 0;
          for (let nl = all.indexOf(0x0a, start); nl !== -1; nl = all.indexOf(0x0a, start)) {
            if (nl > start) {
              const line = stripCR(all.subarray(start, nl));
              if (line.length) rawLines.push(Buffer.from(line));
            }
            start = nl + 1;
          }
          this.remainder = start < all.length ? Buffer.from(all.subarray(start)) : Buffer.alloc(0);
        }
      }
    } catch {
      // File may not exist yet at run start.
    } finally {
      await fh?.close().catch(() => {});
    }

    if (flush && this.remainder.length) {
      const tail = stripCR(this.remainder);
      if (tail.length) rawLines.push(tail);
      this.remainder = Buffer.alloc(0);
    }

    const parsedEvents: SkydiveRawEvent[] = [];
    for (const buf of rawLines) {
      const text = buf.toString("utf8").trim();
      if (!text) continue;
      try {
        const ev = asRec(JSON.parse(text));
        if (ev) {
          parsedEvents.push(ev);
          this.onEvent?.(ev);
        } else {
          this.onMalformed?.(text, new Error("Expected JSON object"));
        }
      } catch (err) {
        this.onMalformed?.(text, err);
      }
    }

    if (parsedEvents.length && this.onBatch) {
      this.onBatch(parsedEvents);
    }
    return parsedEvents;
  }
}
