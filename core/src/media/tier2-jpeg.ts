import type { DeviceId, DeviceScreenshotResponse } from "@anyscreendive/protocol";
import type { DeviceDriverPort } from "../plugins/types.ts";

interface CachedFrame {
  readonly expiresAtMs: number;
  readonly frame: DeviceScreenshotResponse;
}

/**
 * Singleflight on-demand JPEG/PNG screenshot sampler with optional short TTL cache.
 */
export class Tier2ScreenshotSampler {
  private readonly ttlMs: number;
  private readonly cache = new Map<string, CachedFrame>();
  private readonly inFlight = new Map<string, Promise<DeviceScreenshotResponse>>();

  constructor(ttlMs = 250) {
    this.ttlMs = Math.max(0, ttlMs);
  }

  async sample(
    port: DeviceDriverPort,
    deviceId: DeviceId,
    options?: { force?: boolean; signal?: AbortSignal },
  ): Promise<DeviceScreenshotResponse> {
    const key = `${port.pluginId}:${deviceId}`;
    if (!options?.force && this.ttlMs > 0) {
      const hit = this.cache.get(key);
      if (hit && Date.now() < hit.expiresAtMs) return hit.frame;
    }
    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const task = port
      .screenshot(deviceId, { signal: options?.signal })
      .then((frame) => {
        if (this.ttlMs > 0) {
          this.cache.set(key, { expiresAtMs: Date.now() + this.ttlMs, frame });
        }
        return frame;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, task);
    return task;
  }

  invalidate(pluginId: string, deviceId: string): void {
    this.cache.delete(`${pluginId}:${deviceId}`);
  }
}
