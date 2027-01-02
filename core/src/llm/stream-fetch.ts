import { Agent, EnvHttpProxyAgent, fetch as undiciFetch, type Dispatcher, type RequestInit as UndiciRequestInit } from "undici";
import { isLoopbackUrl, normalizeNoProxyForNode, sanitizeNoProxyForPython } from "../shared/utils.ts";

export { normalizeNoProxyForNode, sanitizeNoProxyForPython };

export interface SessionFetchOptions {
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
  connectTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface SessionFetchHandle {
  readonly fetch: typeof globalThis.fetch;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * Creates dedicated bounded-timeout `undici` dispatchers + bound `fetch`:
 * loopback targets bypass proxies via `directAgent`, remote targets honor
 * `HTTP(S)_PROXY`/`NO_PROXY` with bounded connect/headers/body timeouts.
 * Never mutates `globalThis.fetch`.
 */
export function createSessionFetch(opts: SessionFetchOptions = {}): SessionFetchHandle {
  const env = opts.env ?? process.env;
  const directAgent = new Agent({
    connectTimeout: opts.connectTimeoutMs ?? 10_000,
    headersTimeout: opts.headersTimeoutMs ?? 60_000,
    bodyTimeout: opts.bodyTimeoutMs ?? 120_000,
  });
  const httpProxy = env.HTTP_PROXY ?? env.http_proxy ?? "";
  const httpsProxy = env.HTTPS_PROXY ?? env.https_proxy ?? "";
  const remoteTimeouts = {
    connectTimeout: opts.connectTimeoutMs ?? 15_000,
    headersTimeout: opts.headersTimeoutMs ?? 60_000,
    bodyTimeout: opts.bodyTimeoutMs ?? 90_000,
  };
  const remoteAgent: Dispatcher =
    httpProxy || httpsProxy
      ? new EnvHttpProxyAgent({
          ...(httpProxy ? { httpProxy } : {}),
          ...(httpsProxy ? { httpsProxy } : {}),
          noProxy: normalizeNoProxyForNode(env.NO_PROXY ?? env.no_proxy ?? ""),
          ...remoteTimeouts,
        })
      : new Agent(remoteTimeouts);

  const boundFetch: typeof globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const initRec = init as UndiciRequestInit | undefined;
    const reqInit: UndiciRequestInit = {
      ...initRec,
      dispatcher: initRec?.dispatcher ?? (isLoopbackUrl(urlStr) ? directAgent : remoteAgent),
    };
    const response = await undiciFetch(urlStr, reqInit);
    return response as unknown as Response;
  };

  const dispose = async () => {
    await Promise.allSettled([directAgent.close(), remoteAgent.close()]);
  };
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
