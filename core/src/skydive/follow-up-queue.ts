import { randomUUID } from "node:crypto";
import type { ChatImageAttachment, FollowUpQueueItem } from "@anyscreendive/protocol";

export type FollowUpMoveDirection = "up" | "down";

export function rewriteChatMediaRelativePath(rawPath: string, fromSessionId: string, toSessionId: string): string {
  const lead = rawPath.startsWith("/") ? "/" : "";
  const prefix = `${lead}chat-media/${fromSessionId}/`;
  return rawPath.startsWith(prefix) ? `${lead}chat-media/${toSessionId}/${rawPath.slice(prefix.length)}` : rawPath;
}

const clone = (items: readonly FollowUpQueueItem[]): FollowUpQueueItem[] =>
  items.map((i) => ({ ...i, images: i.images ? [...i.images] : undefined }));

export class FollowUpQueueStore {
  private queue: FollowUpQueueItem[];
  constructor(initial: readonly FollowUpQueueItem[] = []) {
    this.queue = clone(initial);
  }
  get items(): readonly FollowUpQueueItem[] {
    return this.queue;
  }
  get isEmpty(): boolean {
    return this.queue.length === 0;
  }
  get count(): number {
    return this.queue.length;
  }

  enqueue(
    text: string,
    images: readonly ChatImageAttachment[] = [],
    createdAtMs = Date.now(),
    id: string = randomUUID(),
  ): FollowUpQueueItem | null {
    const trimmed = text.trim();
    if (!trimmed && !images.length) return null;
    const item: FollowUpQueueItem = {
      id,
      text: trimmed,
      images: images.length ? [...images] : [],
      createdAtMs,
    };
    this.queue.push(item);
    return item;
  }

  edit(id: string, text: string): boolean {
    const i = this.queue.findIndex((x) => x.id === id);
    if (i === -1) return false;
    const trimmed = text.trim();
    if (!trimmed && !this.queue[i]!.images?.length) {
      this.queue.splice(i, 1);
      return true;
    }
    this.queue[i] = { ...this.queue[i]!, text: trimmed };
    return true;
  }

  remove(id: string): FollowUpQueueItem | null {
    const i = this.queue.findIndex((x) => x.id === id);
    return i === -1 ? null : (this.queue.splice(i, 1)[0] ?? null);
  }

  move(id: string, dir: FollowUpMoveDirection): boolean {
    const i = this.queue.findIndex((x) => x.id === id);
    const t = i + (dir === "up" ? -1 : 1);
    if (i === -1 || t < 0 || t >= this.queue.length) return false;
    [this.queue[i], this.queue[t]] = [this.queue[t]!, this.queue[i]!];
    return true;
  }

  dequeueNext(): FollowUpQueueItem | null {
    return this.queue.shift() ?? null;
  }
  replaceAll(next: readonly FollowUpQueueItem[]): void {
    this.queue = clone(next);
  }
  clear(): void {
    this.queue = [];
  }

  migrateMediaPaths(fromId: string, toId: string): boolean {
    if (!fromId || !toId || fromId === toId || !this.queue.length) return false;
    let changed = false;
    this.queue = this.queue.map((item) => {
      if (!item.images?.length) return item;
      const images = item.images.map((img) => {
        if (!img.relativePath) return img;
        const rw = rewriteChatMediaRelativePath(img.relativePath, fromId, toId);
        if (rw !== img.relativePath) changed = true;
        return rw === img.relativePath ? img : { ...img, relativePath: rw };
      });
      return { ...item, images };
    });
    return changed;
  }
}
