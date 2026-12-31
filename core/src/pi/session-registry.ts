/** LRU-bounded `SessionRegistry` with turn-safe deferred disposal. */

import type { DeviceId, PluginId } from "@anyscreendive/protocol";
import { LRUCache } from "lru-cache";
import PQueue from "p-queue";
import { SessionController, type SessionControllerOptions } from "./session-controller.ts";

export interface SessionRegistryOptions {
  readonly maxSessions?: number;
  readonly idleTtlMs?: number;
}

export class SessionRegistry implements AsyncDisposable {
  private readonly controllers: LRUCache<string, SessionController>;
  private readonly deferredDispose = new Map<string, SessionController>();
  private readonly pendingIdleListeners = new Map<string, () => void>();
  private readonly sessionLocks = new Map<string, PQueue>();

  constructor(opts: SessionRegistryOptions = {}) {
    this.controllers = new LRUCache<string, SessionController>({
      max: Math.max(1, opts.maxSessions ?? 32),
      ttl: Math.max(1, opts.idleTtlMs ?? 30 * 60_000),
      allowStale: false,
      dispose: (ctrl, key, reason) => {
        if (reason === "set") return;
        if (ctrl.isTurnActive && (reason === "evict" || reason === "expire")) {
          // Never tear down an in-flight turn; dispose deterministically once ALL queued turns drain.
          this.detachIdleListener(key, ctrl);
          this.deferredDispose.set(key, ctrl);
          const onIdle = () => {
            if (ctrl.isTurnActive) return;
            ctrl.off("turn_idle", onIdle);
            if (this.pendingIdleListeners.get(key) === onIdle) this.pendingIdleListeners.delete(key);
            if (this.deferredDispose.get(key) === ctrl) {
              this.deferredDispose.delete(key);
              void ctrl.dispose();
            }
          };
          this.pendingIdleListeners.set(key, onIdle);
          ctrl.on("turn_idle", onIdle);
          return;
        }
        this.detachIdleListener(key, ctrl);
        void ctrl.dispose();
      },
    });
  }

  private detachIdleListener(key: string, ctrl: SessionController): void {
    const prev = this.pendingIdleListeners.get(key);
    if (prev) {
      ctrl.off("turn_idle", prev);
      this.pendingIdleListeners.delete(key);
    }
  }

  private restoreDeferred(sessionId: string): SessionController | undefined {
    const deferred = this.deferredDispose.get(sessionId);
    if (!deferred) return undefined;
    this.detachIdleListener(sessionId, deferred);
    this.deferredDispose.delete(sessionId);
    this.controllers.set(sessionId, deferred);
    return deferred;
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
    return this.controllers.get(sessionId) ?? this.restoreDeferred(sessionId);
  }

  /** Serializes target compatibility checks, controller rebinding, and turn enqueueing per `sessionId`. */
  withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    let queue = this.sessionLocks.get(sessionId);
    if (!queue) {
      const created = new PQueue({ concurrency: 1 });
      created.on("idle", () => {
        if (created.size === 0 && created.pending === 0 && this.sessionLocks.get(sessionId) === created) {
          this.sessionLocks.delete(sessionId);
        }
      });
      this.sessionLocks.set(sessionId, created);
      queue = created;
    }
    return queue.add(fn) as Promise<T>;
  }

  withCurrentController<T>(controller: SessionController, fn: () => Promise<T>): Promise<T> {
    return this.withSessionLock(controller.sessionId, async () => {
      if (this.get(controller.sessionId) !== controller) throw new Error("Session controller is no longer current");
      return fn();
    });
  }

  getOrCreate(opts: SessionControllerOptions): SessionController {
    const existing = this.get(opts.sessionId);
    if (existing) {
      if (existing.pluginId !== opts.pluginId || existing.deviceId !== opts.deviceId) {
        throw new Error(
          `Session '${opts.sessionId}' is bound to '${existing.pluginId}:${existing.deviceId}', cannot bind to '${opts.pluginId}:${opts.deviceId}'.`,
        );
      }
      this.controllers.set(opts.sessionId, existing);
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
    if (ctrl) this.detachIdleListener(sessionId, ctrl);
    this.controllers.delete(sessionId);
    this.deferredDispose.delete(sessionId);
    if (ctrl) await ctrl.dispose();
  }

  async dispose(): Promise<void> {
    const all = this.list();
    for (const [key, ctrl] of this.deferredDispose.entries()) {
      this.detachIdleListener(key, ctrl);
    }
    this.controllers.clear();
    this.deferredDispose.clear();
    await Promise.allSettled(all.map((ctrl) => ctrl.dispose()));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
