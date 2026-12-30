import { Agent, fetch as undiciFetch, type Dispatcher, type RequestInit as UndiciRequestInit } from "undici";
import { isLoopbackUrl, normalizeNoProxyForNode, sanitizeNoProxyForPython } from "../shared/utils.ts";

export { normalizeNoProxyForNode, sanitizeNoProxyForPython };

export interface SessionFetchOptions {
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
  connectTimeoutMs?: number;
}

export interface SessionFetchHandle {
  readonly fetch: typeof globalThis.fetch;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * Creates a dedicated `undici.Agent` + bound `fetch` that bypasses HTTP(S)_PROXY
 * for loopback targets and never mutates `globalThis.fetch`.
 */
export function createSessionFetch(opts: SessionFetchOptions = {}): SessionFetchHandle {
  const directAgent = new Agent({
    connectTimeout: opts.connectTimeoutMs ?? 10_000,
    headersTimeout: opts.headersTimeoutMs ?? 60_000,
    bodyTimeout: opts.bodyTimeoutMs ?? 120_000,
  });

  const boundFetch: typeof globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const reqInit: UndiciRequestInit = {
      ...(init as UndiciRequestInit),
      ...(isLoopbackUrl(urlStr) ? { dispatcher: directAgent } : {}),
    };
    const response = await undiciFetch(urlStr, reqInit);
    return response as unknown as Response;
  };

  const dispose = () => directAgent.close();
  return {
    fetch: boundFetch,
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
}

export function createDedicatedAgent(opts: SessionFetchOptions = {}): Dispatcher {
  return new Agent({
    connectTimeout: opts.connectTimeoutMs ?? 10_000,
    headersTimeout: opts.headersTimeoutMs ?? 60_000,
    bodyTimeout: opts.bodyTimeoutMs ?? 120_000,
  });
}

export function buildLoopbackSafeEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  target: "node" | "python" = "node",
): Record<string, string> {
  const existing = baseEnv.NO_PROXY ?? baseEnv.no_proxy ?? "";
  const value =
    target === "python" ? sanitizeNoProxyForPython(existing) : normalizeNoProxyForNode(existing);
  return {
    NO_PROXY: value,
    no_proxy: value,
  };
}
