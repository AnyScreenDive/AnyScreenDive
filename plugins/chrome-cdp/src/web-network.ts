import {
  buildFetchPatterns,
  matchHttpMock,
  urlMatchesPattern,
  urlQueryMatches,
  type HeaderRule,
  type HttpMockRule,
} from "./network-matcher.ts";

export * from "./network-matcher.ts";

export const MAX_NETWORK_LOG_ENTRIES = 2_000;
export const MAX_CONSOLE_ERRORS = 100;
export const MAX_DIALOG_ENTRIES = 50;
export const MAX_INFLIGHT_REQUESTS = 200;
const CODE_RESOURCE_TYPES = new Set(["Document", "Script", "Stylesheet"]);

export interface NetworkResponseRecord {
  readonly url: string;
  readonly method: string;
  readonly status: number;
  readonly resourceType: string;
  readonly mocked: boolean;
  readonly tsMs: number;
}

export interface ConsoleErrorEntry {
  readonly level: string;
  readonly text: string;
  readonly url?: string;
  readonly lineNumber?: number;
  readonly tsMs: number;
}

export interface FailedRequestEntry {
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
  readonly errorText: string;
  readonly tsMs: number;
}

export interface DialogEntry {
  readonly type: string;
  readonly message: string;
  readonly handledAt: number;
  readonly accepted: boolean;
}

interface InflightEntry {
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
  readonly startedAtMonoMs: number;
  readonly startedAtMs: number;
}

export function capString(value: unknown, max = 300): string {
  const s = typeof value === "string" ? value.trim() : "";
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

export class NetworkResponseLog {
  readonly maxRecords: number;
  private readonly records: NetworkResponseRecord[] = [];

  constructor(maxRecords = MAX_NETWORK_LOG_ENTRIES) {
    this.maxRecords = Math.max(1, Math.trunc(maxRecords));
  }

  get size(): number {
    return this.records.length;
  }

  clear(): void {
    this.records.length = 0;
  }

  record(entry: NetworkResponseRecord): void {
    this.records.push(entry);
    if (this.records.length > this.maxRecords) {
      this.records.splice(0, this.records.length - this.maxRecords);
    }
  }

  query(filter: {
    urlPattern?: string;
    method?: string;
    status?: number;
    mocked?: boolean;
    query?: Readonly<Record<string, string>>;
  } = {}): NetworkResponseRecord[] {
    const pat = filter.urlPattern?.trim() ?? "";
    const meth = filter.method?.trim().toUpperCase() ?? "";
    return this.records.filter(
      (r) =>
        (!pat || urlMatchesPattern(r.url, pat)) &&
        (!meth || r.method.toUpperCase() === meth) &&
        (filter.status === undefined || r.status === filter.status) &&
        (filter.mocked === undefined || r.mocked === filter.mocked) &&
        urlQueryMatches(r.url, filter.query),
    );
  }

  count(filter: {
    urlPattern?: string;
    method?: string;
    status?: number;
    mocked?: boolean;
    query?: Readonly<Record<string, string>>;
  } = {}): number {
    return this.query(filter).length;
  }
}

export class WebNetworkState {
  readonly networkLog = new NetworkResponseLog(MAX_NETWORK_LOG_ENTRIES);
  readonly consoleErrors: ConsoleErrorEntry[] = [];
  readonly consoleWarnings: ConsoleErrorEntry[] = [];
  readonly uncaughtExceptions: string[] = [];
  readonly failedRequests: FailedRequestEntry[] = [];
  readonly dialogs: DialogEntry[] = [];
  readonly inflight = new Map<string, InflightEntry>();
  private lastActivityMonoMs = performance.now();
  private mockRules: HttpMockRule[] = [];
  private mockHits = new Map<string, number>();
  private globalHeaders: Record<string, string> = {};
  private headerRules: HeaderRule[] = [];
  private readonly pendingMockedResponses = new Map<string, number[]>();

  private mockKey(url: string, method: string): string {
    return `${method.toUpperCase()} ${url.trim()}`;
  }

  markMockedResponse(url: string, method: string, nowMs = Date.now()): void {
    const key = this.mockKey(url, method);
    const expiresAt = nowMs + 10_000;
    const queue = this.pendingMockedResponses.get(key);
    if (queue) {
      queue.push(expiresAt);
      if (queue.length > 64) queue.splice(0, queue.length - 64);
    } else {
      if (this.pendingMockedResponses.size >= MAX_INFLIGHT_REQUESTS) {
        const oldest = this.pendingMockedResponses.keys().next().value;
        if (oldest !== undefined) this.pendingMockedResponses.delete(oldest);
      }
      this.pendingMockedResponses.set(key, [expiresAt]);
    }
  }

  private consumeMockedResponse(url: string, method: string, nowMs = Date.now()): boolean {
    const key = this.mockKey(url, method);
    const queue = this.pendingMockedResponses.get(key);
    if (!queue) return false;
    while (queue.length > 0 && queue[0]! < nowMs) queue.shift();
    if (queue.length === 0) {
      this.pendingMockedResponses.delete(key);
      return false;
    }
    queue.shift();
    if (queue.length === 0) this.pendingMockedResponses.delete(key);
    return true;
  }

  getMockSummary(): {
    totalRules: number;
    totalHits: number;
    fetchEnabled: boolean;
    rules: Array<{
      name: string;
      hits: number;
      minHits: number;
      satisfied: boolean;
      expectationMet: boolean | null;
      active: boolean;
      match: { url: string; method: string; query: Record<string, string> };
      response: { status: number; delayMs: number; abort: boolean };
    }>;
  } {
    let totalHits = 0;
    const fetchEnabled = this.getFetchPatterns().length > 0;
    const rules = this.mockRules.map((r) => {
      const hits = this.mockHits.get(r.name) ?? 0;
      totalHits += hits;
      const hasExpectation = r.minHits > 0;
      const expectationMet = hasExpectation ? hits >= r.minHits : null;
      return {
        name: r.name,
        hits,
        minHits: r.minHits,
        satisfied: hasExpectation ? hits >= r.minHits : true,
        expectationMet,
        active: true,
        match: { url: r.match.url, method: r.match.method, query: { ...r.match.query } },
        response: { status: r.response.status, delayMs: r.response.delayMs, abort: r.response.abort },
      };
    });
    return { totalRules: this.mockRules.length, totalHits, fetchEnabled, rules };
  }

  setMocks(rules: readonly HttpMockRule[], replace = true): void {
    this.mockRules = replace ? [...rules] : [...this.mockRules, ...rules];
    if (replace) this.mockHits.clear();
    for (const r of this.mockRules) {
      if (!this.mockHits.has(r.name)) this.mockHits.set(r.name, 0);
    }
  }

  clearMocks(): void {
    this.mockRules = [];
    this.mockHits.clear();
  }

  setHeaders(globalHeaders: Record<string, string>, rules: readonly HeaderRule[]): void {
    this.globalHeaders = { ...globalHeaders };
    this.headerRules = [...rules];
  }

  getFetchPatterns(): Array<{ urlPattern: string; requestStage: "Request" }> {
    return buildFetchPatterns(this.mockRules, this.headerRules, Object.keys(this.globalHeaders).length > 0);
  }

  matchMockPreflight(url: string, method: string): HttpMockRule | null {
    return matchHttpMock(this.mockRules, { url, method, preflight: true });
  }

  matchesMockPreflight(url: string, method: string): boolean {
    return this.matchMockPreflight(url, method) !== null;
  }

  hasExplicitMock(url: string, method: string, postData = ""): boolean {
    return matchHttpMock(this.mockRules, { url, method, postData, requireExplicitMethod: true }) !== null;
  }

  matchMockAndRecord(url: string, method: string, postData = ""): { rule: HttpMockRule; hitIndex: number } | null {
    const matched = matchHttpMock(this.mockRules, { url, method, postData });
    if (!matched) return null;
    const hitIndex = (this.mockHits.get(matched.name) ?? 0) + 1;
    this.mockHits.set(matched.name, hitIndex);
    return { rule: matched, hitIndex };
  }

  computeMergedHeaders(url: string, baseHeaders: Record<string, unknown>): Array<{ name: string; value: string }> | null {
    const overrides: Record<string, string> = { ...this.globalHeaders };
    let matchedScoped = false;
    for (const rule of this.headerRules) {
      if (rule.matchPatterns.some((p) => urlMatchesPattern(url, p))) {
        Object.assign(overrides, rule.headers);
        matchedScoped = true;
      }
    }
    if (!matchedScoped && Object.keys(this.globalHeaders).length === 0) return null;
    const merged = new Map<string, { name: string; value: string }>();
    for (const [k, v] of Object.entries(baseHeaders)) {
      merged.set(k.toLowerCase(), { name: k, value: String(v ?? "") });
    }
    for (const [k, v] of Object.entries(overrides)) {
      merged.set(k.toLowerCase(), { name: k, value: v });
    }
    return [...merged.values()];
  }

  recordConsoleApi(params: Record<string, unknown>, nowMs = Date.now()): void {
    const level = String(params.type ?? "").toLowerCase();
    if (level !== "error" && level !== "warning" && level !== "assert") return;
    const args = Array.isArray(params.args) ? params.args : [];
    const text = capString(
      args
        .map((a) => {
          if (!a || typeof a !== "object") return String(a ?? "");
          const rec = a as Record<string, unknown>;
          return String(rec.value ?? rec.description ?? rec.type ?? "");
        })
        .filter(Boolean)
        .join(" "),
    );
    if (!text) return;
    const trace = params.stackTrace as { callFrames?: Array<{ url?: string; lineNumber?: number }> } | undefined;
    const top = trace?.callFrames?.[0];
    this.pushBounded(
      level === "warning" ? this.consoleWarnings : this.consoleErrors,
      {
        level,
        text,
        tsMs: nowMs,
        ...(top?.url ? { url: capString(top.url, 200) } : {}),
        ...(typeof top?.lineNumber === "number" ? { lineNumber: top.lineNumber } : {}),
      },
      MAX_CONSOLE_ERRORS,
    );
  }

  recordException(params: Record<string, unknown>, nowMs = Date.now()): void {
    const details = params.exceptionDetails as Record<string, unknown> | undefined;
    const exc = details?.exception as Record<string, unknown> | undefined;
    const text = capString(exc?.description ?? details?.text ?? "Uncaught exception");
    this.pushBounded(this.uncaughtExceptions, text, MAX_CONSOLE_ERRORS);
    this.pushBounded(
      this.consoleErrors,
      {
        level: "exception",
        text,
        tsMs: nowMs,
        ...(typeof details?.url === "string" && details.url ? { url: capString(details.url, 200) } : {}),
        ...(typeof details?.lineNumber === "number" ? { lineNumber: details.lineNumber } : {}),
      },
      MAX_CONSOLE_ERRORS,
    );
  }

  recordRequestWillBeSent(params: Record<string, unknown>): void {
    const requestId = typeof params.requestId === "string" ? params.requestId : "";
    const req = params.request as Record<string, unknown> | undefined;
    if (!requestId || !req) return;
    if (!this.inflight.has(requestId) && this.inflight.size >= MAX_INFLIGHT_REQUESTS) {
      const oldest = this.inflight.keys().next().value;
      if (oldest !== undefined) this.inflight.delete(oldest);
    }
    this.lastActivityMonoMs = performance.now();
    this.inflight.set(requestId, {
      url: typeof req.url === "string" ? req.url.trim() : "",
      method: String(req.method ?? "GET").toUpperCase(),
      resourceType: typeof params.type === "string" ? params.type : "Other",
      startedAtMonoMs: this.lastActivityMonoMs,
      startedAtMs: Date.now(),
    });
  }

  recordResponseReceived(params: Record<string, unknown>, nowMs = Date.now()): void {
    const requestId = typeof params.requestId === "string" ? params.requestId : "";
    const resp = params.response as Record<string, unknown> | undefined;
    if (!requestId || !resp) return;
    const inf = this.inflight.get(requestId);
    const status = typeof resp.status === "number" ? resp.status : 0;
    const respUrl = typeof resp.url === "string" ? resp.url.trim() : "";
    const url = respUrl || inf?.url || "";
    const method = inf?.method ?? "GET";
    this.lastActivityMonoMs = performance.now();
    if (this.consumeMockedResponse(url, method, nowMs)) return;
    this.networkLog.record({
      url,
      method,
      status,
      resourceType: typeof params.type === "string" ? params.type : (inf?.resourceType ?? "Other"),
      mocked: false,
      tsMs: nowMs,
    });
  }

  recordLoadingFinished(params: Record<string, unknown>): void {
    const requestId = typeof params.requestId === "string" ? params.requestId : "";
    if (requestId) this.inflight.delete(requestId);
    this.lastActivityMonoMs = performance.now();
  }

  recordLoadingFailed(params: Record<string, unknown>, nowMs = Date.now()): void {
    const requestId = typeof params.requestId === "string" ? params.requestId : "";
    const inf = requestId ? this.inflight.get(requestId) : undefined;
    if (requestId) this.inflight.delete(requestId);
    this.lastActivityMonoMs = performance.now();
    this.pushBounded(
      this.failedRequests,
      {
        url: capString(inf?.url ?? "", 300),
        method: inf?.method ?? "GET",
        resourceType: typeof params.type === "string" ? params.type : (inf?.resourceType ?? "Other"),
        errorText: capString(params.errorText ?? "loadingFailed", 160),
        tsMs: nowMs,
      },
      MAX_CONSOLE_ERRORS,
    );
  }

  recordDialog(entry: DialogEntry): void {
    this.pushBounded(
      this.dialogs,
      {
        type: capString(entry.type, 32) || "alert",
        message: typeof entry.message === "string" ? entry.message.trim().slice(0, 300) : "",
        handledAt: entry.handledAt,
        accepted: entry.accepted,
      },
      MAX_DIALOG_ENTRIES,
    );
  }

  clearInflight(): void {
    this.inflight.clear();
    this.pendingMockedResponses.clear();
  }

  clearAll(): void {
    this.networkLog.clear();
    this.consoleErrors.length = 0;
    this.consoleWarnings.length = 0;
    this.uncaughtExceptions.length = 0;
    this.failedRequests.length = 0;
    this.dialogs.length = 0;
    this.inflight.clear();
    this.pendingMockedResponses.clear();
  }

  getActiveInflight(): Array<{ method: string; resourceType: string; url: string; elapsedS: number }> {
    const now = performance.now();
    const out: Array<{ method: string; resourceType: string; url: string; elapsedS: number }> = [];
    for (const inf of this.inflight.values()) {
      const elapsedS = Math.max(0, (now - inf.startedAtMonoMs) / 1000);
      const maxAge = CODE_RESOURCE_TYPES.has(inf.resourceType) ? 45 : 15;
      if (elapsedS <= maxAge) {
        out.push({
          method: inf.method,
          resourceType: inf.resourceType,
          url: inf.url.slice(0, 90),
          elapsedS: Math.round(elapsedS * 10) / 10,
        });
      }
    }
    return out.sort((a, b) => b.elapsedS - a.elapsedS);
  }

  getFreshInflightCount(sinceMs: number): number {
    const now = performance.now();
    let count = 0;
    for (const inf of this.inflight.values()) {
      const elapsedS = Math.max(0, (now - inf.startedAtMonoMs) / 1000);
      const maxAge = CODE_RESOURCE_TYPES.has(inf.resourceType) ? 45 : 15;
      if (elapsedS <= maxAge && inf.startedAtMs >= sinceMs && (inf.resourceType === "XHR" || inf.resourceType === "Fetch" || CODE_RESOURCE_TYPES.has(inf.resourceType))) {
        count += 1;
      }
    }
    return count;
  }

  getIdleSeconds(): number {
    if (this.getActiveInflight().length > 0) return 0;
    return Math.round(Math.max(0, (performance.now() - this.lastActivityMonoMs) / 1000) * 10) / 10;
  }

  private pushBounded<T>(arr: T[], item: T, limit: number): void {
    arr.push(item);
    if (arr.length > limit) arr.splice(0, arr.length - limit);
  }
}
