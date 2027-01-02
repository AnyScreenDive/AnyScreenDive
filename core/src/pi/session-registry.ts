/** LRU-bounded `SessionRegistry` with turn/question-safe deferred disposal and idle eviction. */

import type { DeviceId, PluginId } from "@anyscreendive/protocol";
import { LRUCache } from "lru-cache";
import PQueue from "p-queue";
import { assertHostToolsModeCompatible } from "./safe-read-tool.ts";
import { SessionController, type SessionControllerOptions } from "./session-controller.ts";

const DEFAULT_MAX_SESSIONS = 48;
const DEFAULT_MAX_IDLE_SESSIONS = 16;
const DEFAULT_IDLE_TTL_MS = 4 * 60_000;
const DEFAULT_ORPHAN_TTL_MS = 15 * 60_000;
const DEFAULT_SWEEP_INTERVAL_MS = 30_000;

export interface SessionRegistryOptions {
  readonly maxSessions?: number;
  readonly maxIdleSessions?: number;
  readonly idleTtlMs?: number;
  readonly orphanTtlMs?: number;
  readonly sweepIntervalMs?: number;
}

export class SessionRegistry implements AsyncDisposable {
  private readonly controllers: LRUCache<string, SessionController>;
  private readonly deferredDispose = new Map<string, SessionController>();
  private readonly sessionLocks = new Map<string, PQueue>();
  private readonly pinnedSessions = new Map<string, number>();
  private readonly lastActivityAtMs = new Map<string, number>();
  private readonly activityOrder = new Map<string, number>();
  private readonly offlineAtMs = new Map<string, number>();
  private readonly controllerListeners = new WeakMap<
    SessionController,
    { onIdle: () => void; onPending: () => void }
  >();
  private readonly maxIdleSessions: number;
  private readonly idleTtlMs: number;
  private readonly orphanTtlMs: number;
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private activitySeq = 0;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(opts: SessionRegistryOptions = {}) {
    const maxSessions = Math.max(1, opts.maxSessions ?? DEFAULT_MAX_SESSIONS);
    this.maxIdleSessions = Math.max(1, Math.min(maxSessions, opts.maxIdleSessions ?? DEFAULT_MAX_IDLE_SESSIONS));
    this.idleTtlMs = Math.max(1, opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS);
    this.orphanTtlMs = Math.max(1, opts.orphanTtlMs ?? DEFAULT_ORPHAN_TTL_MS);
    this.controllers = new LRUCache<string, SessionController>({
      max: maxSessions,
      allowStale: false,
      dispose: (ctrl, key, reason) => this.handleCacheDisposal(ctrl, key, reason),
    });
    const defaultSweepMs = Math.max(10, Math.min(DEFAULT_SWEEP_INTERVAL_MS, Math.floor(this.idleTtlMs / 2)));
    const sweepMs = Math.max(1, opts.sweepIntervalMs ?? defaultSweepMs);
    this.sweepTimer = setInterval(() => this.sweep(Date.now()), sweepMs);
    this.sweepTimer.unref?.();
  }

  private touch(key: string, now: number): void {
    this.lastActivityAtMs.set(key, now);
    this.activitySeq += 1;
    this.activityOrder.set(key, this.activitySeq);
  }

  private cleanupMetadata(key: string): void {
    this.lastActivityAtMs.delete(key);
    this.activityOrder.delete(key);
    this.offlineAtMs.delete(key);
  }

  private isOrphanExpired(ctrl: SessionController, now: number): boolean {
    if (!ctrl.pendingQuestion || !ctrl.isOffline) return false;
    const offlineAt = this.offlineAtMs.get(ctrl.sessionId);
    return offlineAt !== undefined && now - offlineAt >= this.orphanTtlMs;
  }

  private isPinnedOrLocked(sessionId: string): boolean {
    return this.pinnedSessions.has(sessionId) || this.sessionLocks.has(sessionId);
  }

  private shouldProtect(ctrl: SessionController, now: number): boolean {
    if (this.isPinnedOrLocked(ctrl.sessionId)) return true;
    if (ctrl.isTurnActive) return true;
    if (!ctrl.pendingQuestion) return false;
    if (!ctrl.isOffline) return true;
    return !this.isOrphanExpired(ctrl, now);
  }

  private attachController(key: string, ctrl: SessionController): void {
    if (this.controllerListeners.has(ctrl)) return;
    const onIdle = () => this.handleControllerIdle(key, ctrl);
    const onPending = () => this.handleControllerIdle(key, ctrl);
    this.controllerListeners.set(ctrl, { onIdle, onPending });
    ctrl.on("turn_idle", onIdle);
    ctrl.on("pending_question_changed", onPending);
  }

  private detachControllerListeners(ctrl: SessionController): void {
    const listeners = this.controllerListeners.get(ctrl);
    if (!listeners) return;
    ctrl.off("turn_idle", listeners.onIdle);
    ctrl.off("pending_question_changed", listeners.onPending);
    this.controllerListeners.delete(ctrl);
  }

  private handleControllerIdle(key: string, ctrl: SessionController): void {
    if (this.disposed) return;
    if (this.controllers.peek(key) !== ctrl && this.deferredDispose.get(key) !== ctrl) return;
    const now = Date.now();
    this.touch(key, now);
    this.sweep(now);
  }

  private handleCacheDisposal(
    ctrl: SessionController,
    key: string,
    reason: "set" | "evict" | "delete" | "expire" | "fetch",
  ): void {
    if (reason === "set") return;
    if (!this.disposed && this.shouldProtect(ctrl, Date.now())) {
      // Never tear down an in-flight turn or a live pending question; dispose once it clears (or orphans).
      this.deferredDispose.set(key, ctrl);
      return;
    }
    this.cleanupMetadata(key);
    this.detachControllerListeners(ctrl);
    void ctrl.dispose();
  }

  private restoreDeferred(sessionId: string): SessionController | undefined {
    const deferred = this.deferredDispose.get(sessionId);
    if (!deferred) return undefined;
    const now = Date.now();
    if (this.isOrphanExpired(deferred, now)) {
      this.deferredDispose.delete(sessionId);
      this.cleanupMetadata(sessionId);
      this.detachControllerListeners(deferred);
      void deferred.dispose();
      return undefined;
    }
    this.deferredDispose.delete(sessionId);
    this.touch(sessionId, now);
    this.controllers.set(sessionId, deferred);
    return deferred;
  }

  private sweep(now: number): void {
    if (this.disposed) return;
    for (const [key, ctrl] of [...this.deferredDispose.entries()]) {
      if (this.shouldProtect(ctrl, now)) continue;
      this.deferredDispose.delete(key);
      this.cleanupMetadata(key);
      this.detachControllerListeners(ctrl);
      void ctrl.dispose();
    }
    const idle: Array<{ key: string; order: number }> = [];
    for (const [key, ctrl] of [...this.controllers.entries()]) {
      if (this.isPinnedOrLocked(key)) continue;
      if (this.isOrphanExpired(ctrl, now)) {
        this.controllers.delete(key);
        continue;
      }
      if (ctrl.isTurnActive || ctrl.pendingQuestion) continue;
      const last = this.lastActivityAtMs.get(key) ?? 0;
      if (now - last >= this.idleTtlMs) {
        this.controllers.delete(key);
        continue;
      }
      idle.push({ key, order: this.activityOrder.get(key) ?? 0 });
    }
    if (idle.length <= this.maxIdleSessions) return;
    idle.sort((a, b) => a.order - b.order);
    for (let i = 0; i < idle.length - this.maxIdleSessions; i += 1) {
      this.controllers.delete(idle[i]!.key);
    }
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
    const now = Date.now();
    for (const ctrl of this.list()) {
      if (ctrl.pluginId === pluginId && ctrl.deviceId === deviceId) {
        ctrl.markOffline();
        this.offlineAtMs.set(ctrl.sessionId, now);
        count += 1;
      }
    }
    this.sweep(now);
    return count;
  }

  get(sessionId: string): SessionController | undefined {
    const ctrl = this.controllers.get(sessionId);
    if (ctrl) {
      this.touch(sessionId, Date.now());
      return ctrl;
    }
    return this.restoreDeferred(sessionId);
  }

  /** Ref-counts a startup/handoff guard so concurrent sweeps cannot evict a session before its turn starts. */
  pin(sessionId: string): () => void {
    this.pinnedSessions.set(sessionId, (this.pinnedSessions.get(sessionId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = this.pinnedSessions.get(sessionId) ?? 0;
      if (count <= 1) {
        this.pinnedSessions.delete(sessionId);
        if (!this.disposed) this.sweep(Date.now());
      } else {
        this.pinnedSessions.set(sessionId, count - 1);
      }
    };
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
      assertHostToolsModeCompatible(opts.sessionId, existing.hostToolsMode, opts.hostToolsMode ?? "full");
      this.controllers.set(opts.sessionId, existing);
      this.touch(opts.sessionId, Date.now());
      this.sweep(Date.now());
      return existing;
    }
    const ctrl = new SessionController(opts);
    this.attachController(opts.sessionId, ctrl);
    const now = Date.now();
    this.touch(opts.sessionId, now);
    this.controllers.set(opts.sessionId, ctrl);
    this.sweep(now);
    return ctrl;
  }

  list(): SessionController[] {
    return [...new Set([...this.controllers.values(), ...this.deferredDispose.values()])];
  }

  purgeStale(): void {
    this.sweep(Date.now());
  }

  async remove(sessionId: string): Promise<void> {
    const ctrl = this.controllers.get(sessionId) ?? this.deferredDispose.get(sessionId);
    if (ctrl) this.detachControllerListeners(ctrl);
    this.cleanupMetadata(sessionId);
    this.deferredDispose.delete(sessionId);
    this.controllers.delete(sessionId);
    if (ctrl) await ctrl.dispose();
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    clearInterval(this.sweepTimer);
    const all = this.list();
    for (const ctrl of all) this.detachControllerListeners(ctrl);
    this.deferredDispose.clear();
    this.controllers.clear();
    this.lastActivityAtMs.clear();
    this.activityOrder.clear();
    this.offlineAtMs.clear();
    this.sessionLocks.clear();
    this.pinnedSessions.clear();
    this.disposePromise = Promise.allSettled(all.map((ctrl) => ctrl.dispose())).then(() => {});
    return this.disposePromise;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
