import PQueue from "p-queue";
import pRetry, { AbortError } from "p-retry";

export const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export class HttpStatusError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string, msg?: string) {
    super(msg ?? `HTTP ${status}${body ? `: ${body.slice(0, 240)}` : ""}`);
    this.name = "HttpStatusError";
    this.status = status;
    this.body = body;
  }
}

export type FetchRetryOptions = {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  retries?: number;
  minTimeout?: number;
  shouldRetry?: (err: Error) => boolean;
};

export const isRetryableHttpError = (err: unknown): boolean =>
  err instanceof HttpStatusError
    ? RETRYABLE_HTTP_STATUSES.has(err.status)
    : err instanceof TypeError || (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));

export function fetchWithRetry(url: string, init: RequestInit = {}, opts: FetchRetryOptions = {}): Promise<Response> {
  const fn = opts.fetch ?? globalThis.fetch;
  const retries = Math.max(0, opts.retries ?? 0);
  const run = () => fn(url, { ...init, ...(init.signal || !opts.timeoutMs ? {} : { signal: AbortSignal.timeout(opts.timeoutMs) }) });
  if (retries === 0) return run();
  return pRetry(run, {
    retries,
    minTimeout: Math.max(0, opts.minTimeout ?? 300),
    factor: 2,
    unref: true,
    shouldRetry: (error) => (opts.shouldRetry ? opts.shouldRetry(error) : isRetryableHttpError(error)),
  });
}

export async function fetchJsonObject(url: string, init: RequestInit = {}, opts: FetchRetryOptions = {}): Promise<Record<string, unknown>> {
  const resp = await fetchWithRetry(url, init, opts);
  const text = await resp.text();
  if (resp.status < 200 || resp.status >= 300) throw new HttpStatusError(resp.status, text);
  const root = asRecord(JSON.parse(text));
  if (!root) throw new Error("Unexpected JSON response");
  return root;
}

export const mapConcurrent = <T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const q = new PQueue({ concurrency: Math.max(1, concurrency) });
  return q.addAll(
    items.map((item) => () =>
      fn(item).catch((e) => {
        q.clear();
        throw e;
      }),
    ),
  );
};

export { AbortError, PQueue, pRetry };
