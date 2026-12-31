import type { DeviceInputEvent } from "@anyscreendive/protocol";

export type CoalescedInputItem =
  | { readonly kind: "json"; readonly event: DeviceInputEvent }
  | { readonly kind: "binary"; readonly packet: Uint8Array; readonly run: () => Promise<void> };

/**
 * Pure per-device coalescing FIFO input queue:
 * - Strictly 1 in-flight dispatch at a time (FIFO ordering guaranteed).
 * - Consecutive trailing `scroll` events accumulate `deltaX`/`deltaY` in place.
 * - Consecutive trailing `pointer` (`hover` or `move`, matching action) overwrite in place.
 * - Discrete events (`down`, `up`, `key`, `text`, `system_key`, `clipboard`, `resize`, `wait`)
 *   never merge or drop.
 */
export class CoalescingInputQueue {
  private readonly pending: Array<{
    item: CoalescedInputItem;
    run: (item: CoalescedInputItem) => Promise<void>;
    waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>;
  }> = [];
  private draining = false;
  private epoch = 0;

  get pendingLength(): number {
    return this.pending.length;
  }

  enqueueJson(event: DeviceInputEvent, dispatch: (ev: DeviceInputEvent) => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const tail = this.pending[this.pending.length - 1];
      if (tail && tail.item.kind === "json") {
        const prev = tail.item.event;
        if (prev.type === "scroll" && event.type === "scroll") {
          tail.item = {
            kind: "json",
            event: {
              type: "scroll",
              x: event.x,
              y: event.y,
              deltaX: prev.deltaX + event.deltaX,
              deltaY: prev.deltaY + event.deltaY,
            },
          };
          tail.waiters.push({ resolve, reject });
          this.kick();
          return;
        }
        if (
          prev.type === "pointer" &&
          event.type === "pointer" &&
          (prev.action === "hover" || prev.action === "move") &&
          prev.action === event.action
        ) {
          tail.item = { kind: "json", event };
          tail.waiters.push({ resolve, reject });
          this.kick();
          return;
        }
      }
      this.pending.push({
        item: { kind: "json", event },
        run: (it) => (it.kind === "json" ? dispatch(it.event) : Promise.resolve()),
        waiters: [{ resolve, reject }],
      });
      this.kick();
    });
  }

  enqueueBinary(packet: Uint8Array, run: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.pending.push({
        item: { kind: "binary", packet, run },
        run: (it) => (it.kind === "binary" ? it.run() : Promise.resolve()),
        waiters: [{ resolve, reject }],
      });
      this.kick();
    });
  }

  clear(): void {
    this.epoch += 1;
    const dropped = this.pending.splice(0, this.pending.length);
    for (const entry of dropped) {
      for (const w of entry.waiters) w.resolve();
    }
  }

  private kick(): void {
    if (this.draining) return;
    this.draining = true;
    const myEpoch = this.epoch;
    void (async () => {
      try {
        while (this.pending.length > 0 && this.epoch === myEpoch) {
          const entry = this.pending.shift()!;
          try {
            await entry.run(entry.item);
            for (const w of entry.waiters) w.resolve();
          } catch (err) {
            for (const w of entry.waiters) w.reject(err);
          }
        }
      } finally {
        if (this.epoch === myEpoch) this.draining = false;
        else {
          this.draining = false;
          if (this.pending.length > 0) this.kick();
        }
      }
    })();
  }
}
