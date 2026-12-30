/** LRU-bounded `SessionRegistry` with turn-safe deferred disposal. */

import type { DeviceId, PluginId } from "@anyscreendive/protocol";
import { LRUCache } from "lru-cache";
import { SessionController, type SessionControllerOptions } from "./session-controller.ts";

export interface SessionRegistryOptions {
  readonly maxSessions?: number;
  readonly idleTtlMs?: number;
}

export class SessionRegistry implements AsyncDisposable {
  private readonly controllers: LRUCache<string, SessionController>;
  private readonly deferredDispose = new Map<string, SessionController>();

  constructor(opts: SessionRegistryOptions = {}) {
    this.controllers = new LRUCache<string, SessionController>({
      max: Math.max(1, opts.maxSessions ?? 32),
      ttl: Math.max(1, opts.idleTtlMs ?? 30 * 60_000),
      allowStale: false,
      dispose: (ctrl, key, reason) => {
        if (reason === "set") return;
        if (ctrl.isTurnActive && (reason === "evict" || reason === "expire")) {
          // Never tear down an in-flight turn; dispose deterministically once idle.
          this.deferredDispose.set(key, ctrl);
          ctrl.once("turn_idle", () => {
            if (!ctrl.isTurnActive && this.deferredDispose.get(key) === ctrl) {
              this.deferredDispose.delete(key);
              void ctrl.dispose();
            }
          });
          return;
        }
        void ctrl.dispose();
      },
    });
  }

  get size(): number {
    return this.controllers.size + this.deferredDispose.size;
  }

  getActiveSessionCount(): number {
    let active = 0;
    for (const ctrl of this.list()) {
      if (ctrl.isTurnActive) active += 1;
    }
    return active;
  }

  markDeviceSessionsOffline(pluginId: PluginId, deviceId: DeviceId): number {
    let count = 0;
    for (const ctrl of this.list()) {
      if (ctrl.pluginId === pluginId && ctrl.deviceId === deviceId) {
        ctrl.markOffline();
        count += 1;
      }
    }
    return count;
  }

  get(sessionId: string): SessionController | undefined {
    return this.controllers.get(sessionId) ?? this.deferredDispose.get(sessionId);
  }

  getOrCreate(opts: SessionControllerOptions): SessionController {
    const existing = this.get(opts.sessionId);
    if (existing) {
      this.controllers.set(opts.sessionId, existing);
      this.deferredDispose.delete(opts.sessionId);
      return existing;
    }
    const ctrl = new SessionController(opts);
    this.controllers.set(opts.sessionId, ctrl);
    return ctrl;
  }

  list(): SessionController[] {
    return [...new Set([...this.controllers.values(), ...this.deferredDispose.values()])];
  }

  purgeStale(): void {
    this.controllers.purgeStale();
  }

  async remove(sessionId: string): Promise<void> {
    const ctrl = this.controllers.get(sessionId) ?? this.deferredDispose.get(sessionId);
    this.controllers.delete(sessionId);
    this.deferredDispose.delete(sessionId);
    if (ctrl) await ctrl.dispose();
  }

  async dispose(): Promise<void> {
    const all = this.list();
    this.controllers.clear();
    this.deferredDispose.clear();
    await Promise.allSettled(all.map((ctrl) => ctrl.dispose()));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
