import {
  OSP_TIMEOUTS_MS,
  type DeviceId,
  type OspCallOptions,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolSpec,
} from "@anyscreendive/protocol";
import type { DeviceDriverPort } from "./types.ts";

export interface DispatchToolCallOptions {
  port: DeviceDriverPort;
  deviceId: DeviceId;
  toolkitId: string;
  toolName: string;
  req: ToolCallRequest;
  spec?: Pick<ToolSpec, "timeoutMs" | "readOnly" | "idempotent">;
  signal?: AbortSignal;
  onProgress?: OspCallOptions["onProgress"];
}

/**
 * Single-layer tool call router forwarding resolved `timeoutMs` (clamped <= 240s)
 * through `OspCallOptions` so `withDriverResilience` enforces it exactly once.
 */
export class ToolDispatcher {
  resolveTimeoutMs(spec?: Pick<ToolSpec, "timeoutMs">): number {
    const raw = spec?.timeoutMs ?? OSP_TIMEOUTS_MS.TOOL_DEFAULT;
    return Math.min(OSP_TIMEOUTS_MS.TOOL_MAX, Math.max(1, Math.trunc(raw)));
  }

  dispatch(opts: DispatchToolCallOptions): Promise<ToolCallResponse> {
    return opts.port.callTool(opts.deviceId, opts.toolkitId, opts.toolName, opts.req, {
      signal: opts.signal,
      timeoutMs: this.resolveTimeoutMs(opts.spec),
      onProgress: opts.onProgress,
    });
  }

  async dispose(): Promise<void> {}

  async [Symbol.asyncDispose](): Promise<void> {}
}
