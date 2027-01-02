import { Agent, EnvHttpProxyAgent, fetch as undiciFetch, type Dispatcher, type RequestInit as UndiciRequestInit } from "undici";
import { isLoopbackUrl, normalizeNoProxyForNode, sanitizeNoProxyForPython } from "../shared/utils.ts";

export { normalizeNoProxyForNode, sanitizeNoProxyForPython };

export interface SessionFetchOptions {
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
  connectTimeoutMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface SessionFetchHandle {
  readonly fetch: typeof globalThis.fetch;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

const sharedAgents = new Map<string, Agent>();

function getSharedAgent(connectTimeout: number, headersTimeout: number, bodyTimeout: number): Agent {
  const key = `${connectTimeout}:${headersTimeout}:${bodyTimeout}`;
  let agent = sharedAgents.get(key);
  if (!agent) {
    agent = new Agent({
      connectTimeout,
      headersTimeout,
      bodyTimeout,
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 60_000,
    });
    sharedAgents.set(key, agent);
  }
  return agent;
}

/**
 * Creates bounded-timeout `undici` dispatchers + bound `fetch`, reusing shared keep-alive
 * `Agent` pools for direct/non-proxied traffic while honoring `HTTP(S)_PROXY`/`NO_PROXY`.
 * Never mutates `globalThis.fetch`.
 */
export function createSessionFetch(opts: SessionFetchOptions = {}): SessionFetchHandle {
  const env = opts.env ?? process.env;
  const directAgent = getSharedAgent(
    opts.connectTimeoutMs ?? 10_000,
    opts.headersTimeoutMs ?? 60_000,
    opts.bodyTimeoutMs ?? 120_000,
  );
  const httpProxy = env.HTTP_PROXY ?? env.http_proxy ?? "";
  const httpsProxy = env.HTTPS_PROXY ?? env.https_proxy ?? "";
  const remoteConnect = opts.connectTimeoutMs ?? 15_000;
  const remoteHeaders = opts.headersTimeoutMs ?? 60_000;
  const remoteBody = opts.bodyTimeoutMs ?? 60_000;
  const ownedProxyAgent =
    httpProxy || httpsProxy
      ? new EnvHttpProxyAgent({
          ...(httpProxy ? { httpProxy } : {}),
          ...(httpsProxy ? { httpsProxy } : {}),
          noProxy: normalizeNoProxyForNode(env.NO_PROXY ?? env.no_proxy ?? ""),
          connectTimeout: remoteConnect,
          headersTimeout: remoteHeaders,
          bodyTimeout: remoteBody,
        })
      : null;
  const remoteAgent: Dispatcher = ownedProxyAgent ?? getSharedAgent(remoteConnect, remoteHeaders, remoteBody);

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
    if (ownedProxyAgent) await ownedProxyAgent.close().catch(() => {});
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

export interface PiStreamRequestBounds {
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly maxRetryDelayMs: number;
}

export interface PiStreamRequestBoundsOptions {
  readonly defaultTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly maxRetryDelayMs?: number;
}

/**
 * Computes deadline-bounded Pi LLM stream request timeout and retry caps.
 * Guarantees positive-integer `timeoutMs` (required by OpenAI/Anthropic SDKs)
 * and disables provider retries near task deadlines to prevent timeout cascades.
 */
export function resolvePiStreamRequestBounds(
  deadlineMs: number | null | undefined,
  nowMs = Date.now(),
  opts: PiStreamRequestBoundsOptions = {},
): PiStreamRequestBounds {
  const defaultTimeoutMs = Math.max(1, Math.floor(opts.defaultTimeoutMs ?? 45_000));
  const defaultMaxRetries = Math.max(0, Math.floor(opts.maxRetries ?? 1));
  const defaultMaxRetryDelayMs = Math.max(0, Math.floor(opts.maxRetryDelayMs ?? 3_000));
  if (typeof deadlineMs !== "number" || !Number.isFinite(deadlineMs)) {
    return {
      timeoutMs: defaultTimeoutMs,
      maxRetries: defaultMaxRetries,
      maxRetryDelayMs: defaultMaxRetryDelayMs,
    };
  }
  const remainingMs = Math.max(0, Math.floor(deadlineMs - nowMs));
  const budgetedMs = remainingMs > 7_000 ? remainingMs - 2_000 : remainingMs;
  return {
    timeoutMs: Math.min(defaultTimeoutMs, Math.max(1_000, budgetedMs)),
    maxRetries: remainingMs > 20_000 ? defaultMaxRetries : 0,
    maxRetryDelayMs: Math.min(defaultMaxRetryDelayMs, Math.max(250, Math.floor(remainingMs * 0.1))),
  };
}

/**
 * Wraps a fetch implementation so each HTTP attempt (headers + streaming body)
 * is bounded by `AbortSignal.timeout(timeoutMs)` composed with any caller signal.
 * Never mutates `globalThis.fetch`.
 */
export function createBoundedAttemptFetch(
  baseFetch: typeof globalThis.fetch,
  timeoutMs: number,
): typeof globalThis.fetch {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return baseFetch;
  const boundedMs = Math.max(1, Math.floor(timeoutMs));
  return (input, init) => {
    const attemptSignal = AbortSignal.timeout(boundedMs);
    const upstreamSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const signal = upstreamSignal ? AbortSignal.any([upstreamSignal, attemptSignal]) : attemptSignal;
    return baseFetch(input, { ...init, signal });
  };
}

/** Merges caller Pi stream options with deadline-bounded timeout/retry caps and bounded fetch. */
export function applyPiStreamRequestBounds<
  TOptions extends {
    timeoutMs?: number;
    maxRetries?: number;
    maxRetryDelayMs?: number;
    fetch?: typeof globalThis.fetch;
  },
>(
  options: TOptions | undefined,
  baseFetch: typeof globalThis.fetch,
  deadlineMs: number | null | undefined,
  nowMs = Date.now(),
  boundsOpts?: PiStreamRequestBoundsOptions,
): TOptions & PiStreamRequestBounds & { fetch: typeof globalThis.fetch } {
  const bounds = resolvePiStreamRequestBounds(deadlineMs, nowMs, boundsOpts);
  const timeoutMs =
    typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.max(1, Math.floor(Math.min(options.timeoutMs, bounds.timeoutMs)))
      : bounds.timeoutMs;
  const maxRetries =
    typeof options?.maxRetries === "number" && Number.isFinite(options.maxRetries) && options.maxRetries >= 0
      ? Math.floor(Math.min(options.maxRetries, bounds.maxRetries))
      : bounds.maxRetries;
  const maxRetryDelayMs =
    typeof options?.maxRetryDelayMs === "number" &&
    Number.isFinite(options.maxRetryDelayMs) &&
    options.maxRetryDelayMs > 0
      ? Math.floor(Math.min(options.maxRetryDelayMs, bounds.maxRetryDelayMs))
      : bounds.maxRetryDelayMs;
  return {
    ...(options ?? ({} as TOptions)),
    timeoutMs,
    maxRetries,
    maxRetryDelayMs,
    fetch: createBoundedAttemptFetch(baseFetch, timeoutMs),
  };
}
