import { LRUCache } from "lru-cache";
import { Agent, fetch as undiciFetch } from "undici";
import {
  CORE_ERROR_CODES,
  OSP_TIMEOUTS_MS,
  ToolCallResponseSchema,
  type DeviceId,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolSpec,
} from "@anyscreendive/protocol";
import { PluginTimeoutError, OspHttpError, type DeviceDriverPort } from "./types.ts";

export interface DispatchToolCallOptions {
  port: DeviceDriverPort;
  deviceId: DeviceId;
  toolkitId: string;
  toolName: string;
  req: ToolCallRequest;
  spec?: Pick<ToolSpec, "timeoutMs" | "readOnly" | "idempotent">;
  signal?: AbortSignal;
}

/**
 * Routes OSP v1 tool calls with per-tool timeouts (default 30s, max 240s) and
 * dedicated per-origin `undici.Agent` dispatchers (never mutating `globalThis.fetch`).
 */
export class ToolDispatcher {
  private readonly agents = new LRUCache<string, Agent>({
    max: 32,
    dispose: (agent) => {
      void agent.close();
    },
  });

  resolveTimeoutMs(spec?: Pick<ToolSpec, "timeoutMs">): number {
    const raw = spec?.timeoutMs ?? OSP_TIMEOUTS_MS.TOOL_DEFAULT;
    return Math.min(OSP_TIMEOUTS_MS.TOOL_MAX, Math.max(1, Math.trunc(raw)));
  }

  private getAgent(origin: string): Agent {
    const cached = this.agents.get(origin);
    if (cached) return cached;
    const ceiling = OSP_TIMEOUTS_MS.TOOL_MAX + OSP_TIMEOUTS_MS.TOOL_CLIENT_MARGIN;
    const agent = new Agent({
      connectTimeout: 10_000,
      headersTimeout: ceiling,
      bodyTimeout: ceiling,
    });
    this.agents.set(origin, agent);
    return agent;
  }

  async dispatch(opts: DispatchToolCallOptions): Promise<ToolCallResponse> {
    const timeoutMs = this.resolveTimeoutMs(opts.spec);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
    try {
      return await opts.port.callTool(opts.deviceId, opts.toolkitId, opts.toolName, opts.req, {
        signal,
      });
    } catch (err) {
      if (err instanceof PluginTimeoutError) throw err;
      if (!opts.signal?.aborted && timeoutSignal.aborted) {
        throw new PluginTimeoutError(
          CORE_ERROR_CODES.TOOL_TIMEOUT,
          `Tool ${opts.toolkitId}/${opts.toolName} timed out after ${timeoutMs}ms`,
        );
      }
      throw err;
    }
  }

  async dispatchHttpJsonRpc(opts: {
    baseUrl: string;
    token?: string;
    deviceId: DeviceId;
    toolkitId: string;
    toolName: string;
    req: ToolCallRequest;
    spec?: Pick<ToolSpec, "timeoutMs">;
    signal?: AbortSignal;
  }): Promise<ToolCallResponse> {
    const timeoutMs = this.resolveTimeoutMs(opts.spec);
    const clientBudgetMs = timeoutMs + OSP_TIMEOUTS_MS.TOOL_CLIENT_MARGIN;
    const url = new URL(
      `/devices/${encodeURIComponent(opts.deviceId)}/tools/${encodeURIComponent(opts.toolkitId)}/${encodeURIComponent(opts.toolName)}`,
      opts.baseUrl,
    );
    const timeoutSignal = AbortSignal.timeout(clientBudgetMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
    try {
      const resp = await undiciFetch(url, {
        method: "POST",
        dispatcher: this.getAgent(url.origin),
        headers: {
          "Content-Type": "application/json",
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        },
        body: JSON.stringify(opts.req),
        signal,
      });
      const text = await resp.text();
      if (!resp.ok) {
        let errorCode = CORE_ERROR_CODES.INTERNAL_ERROR;
        let error = `HTTP ${resp.status}`;
        let outcomeUnknown = resp.status === 504;
        try {
          const parsed = JSON.parse(text) as { errorCode?: string; error?: string; outcomeUnknown?: boolean };
          if (parsed.errorCode) errorCode = parsed.errorCode as typeof errorCode;
          if (parsed.error) error = parsed.error;
          if (typeof parsed.outcomeUnknown === "boolean") outcomeUnknown = parsed.outcomeUnknown;
        } catch {}
        throw new OspHttpError({ status: resp.status, errorCode, message: error, outcomeUnknown });
      }
      return ToolCallResponseSchema.parse(JSON.parse(text));
    } catch (err) {
      if (err instanceof OspHttpError) throw err;
      if (!opts.signal?.aborted && timeoutSignal.aborted) {
        throw new PluginTimeoutError(
          CORE_ERROR_CODES.TOOL_TIMEOUT,
          `Tool RPC ${opts.toolkitId}/${opts.toolName} timed out after ${clientBudgetMs}ms`,
        );
      }
      throw err;
    }
  }

  async dispose(): Promise<void> {
    this.agents.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
