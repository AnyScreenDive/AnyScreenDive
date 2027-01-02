import { z } from "zod";

const VALID_SAME_SITE = new Map<string, "Strict" | "Lax" | "None">([
  ["strict", "Strict"],
  ["lax", "Lax"],
  ["none", "None"],
]);

export const CookieInputSchema = z.object({
  name: z.string().trim().min(1),
  value: z.union([z.string(), z.number(), z.boolean()]).default(""),
  domain: z.string().trim().optional(),
  url: z.string().trim().optional(),
  path: z.string().trim().optional(),
  expires: z.number().finite().optional(),
  expirationDate: z.number().finite().optional(),
  httpOnly: z.boolean().optional(),
  secure: z.boolean().optional(),
  sameSite: z.string().optional(),
});

export type CookieInput = z.infer<typeof CookieInputSchema>;

export interface NormalizedCookie {
  name: string;
  value: string;
  domain?: string;
  url?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export function normalizeCookie(raw: CookieInput, defaultUrl = ""): NormalizedCookie | null {
  const name = raw.name.trim();
  if (!name) return null;
  const cookie: NormalizedCookie = { name, value: String(raw.value ?? "") };
  if (raw.domain?.trim()) cookie.domain = raw.domain.trim();
  if (raw.url?.trim()) cookie.url = raw.url.trim();
  if (raw.path?.trim()) cookie.path = raw.path.trim();
  if (!cookie.domain && !cookie.url && defaultUrl.trim()) cookie.url = defaultUrl.trim();
  const exp = raw.expires ?? raw.expirationDate;
  if (typeof exp === "number" && Number.isFinite(exp) && exp > 0) cookie.expires = exp;
  if (typeof raw.httpOnly === "boolean") cookie.httpOnly = raw.httpOnly;
  if (typeof raw.secure === "boolean") cookie.secure = raw.secure;
  if (raw.sameSite) {
    const ss = VALID_SAME_SITE.get(raw.sameSite.trim().toLowerCase());
    if (ss && (ss !== "None" || cookie.secure === true)) cookie.sameSite = ss;
  }
  return cookie;
}

export function partitionCookiesForCdp(
  cookies: readonly CookieInput[],
  opts: { defaultUrl?: string; nowSec?: number } = {},
): { valid: NormalizedCookie[]; expired: NormalizedCookie[]; invalid: CookieInput[] } {
  const nowSec = opts.nowSec ?? Date.now() / 1000;
  const valid: NormalizedCookie[] = [];
  const expired: NormalizedCookie[] = [];
  const invalid: CookieInput[] = [];
  for (const raw of cookies) {
    const norm = normalizeCookie(raw, opts.defaultUrl);
    if (!norm || (!norm.domain && !norm.url)) invalid.push(raw);
    else if (typeof norm.expires === "number" && norm.expires <= nowSec) expired.push(norm);
    else valid.push(norm);
  }
  return { valid, expired, invalid };
}

export const HeaderRuleSchema = z.object({
  match: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  headers: z.record(z.string(), z.string()),
});

export interface HeaderRule {
  readonly matchPatterns: readonly string[];
  readonly headers: Readonly<Record<string, string>>;
}

export const MockSequenceStepSchema = z
  .object({
    status: z.number().int().min(100).max(599).optional(),
    delayMs: z.number().int().min(0).max(30_000).optional(),
    abort: z.boolean().optional(),
    passthrough: z.boolean().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    json: z.unknown().optional(),
    text: z.string().optional(),
  })
  .strict()
  .refine((obj) => Object.values(obj).some((v) => v !== undefined), {
    message: "Mock sequence step must include at least one response field",
  })
  .refine(
    (obj) =>
      obj.passthrough !== true ||
      (obj.status === undefined &&
        obj.abort === undefined &&
        obj.headers === undefined &&
        obj.json === undefined &&
        obj.text === undefined),
    { message: "Mock sequence step with passthrough=true cannot include response fields" },
  );

export type MockSequenceStep = z.infer<typeof MockSequenceStepSchema>;

export interface ResolvedMockStep {
  readonly status: number;
  readonly delayMs: number;
  readonly abort: boolean;
  readonly passthrough: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly contentType: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseMockSequenceStep(entry: unknown): MockSequenceStep | null {
  if (!isPlainObject(entry) || Object.keys(entry).length === 0) return null;
  const parsed = MockSequenceStepSchema.safeParse(entry);
  return parsed.success ? parsed.data : null;
}

export function urlQueryMatches(
  urlOrParams: string | URLSearchParams,
  expected?: Readonly<Record<string, string>>,
): boolean {
  if (!expected) return true;
  const entries = Object.entries(expected);
  if (entries.length === 0) return true;
  let searchParams: URLSearchParams;
  if (urlOrParams instanceof URLSearchParams) {
    searchParams = urlOrParams;
  } else {
    try {
      searchParams = new URL(urlOrParams).searchParams;
    } catch {
      searchParams = new URLSearchParams();
    }
  }
  return entries.every(([k, v]) => searchParams.getAll(k).includes(v));
}

export const HttpMockRuleSchema = z.object({
  name: z.string().trim().optional(),
  match: z.object({
    url: z.string().trim().min(1),
    method: z.string().trim().optional(),
    query: z.record(z.string(), z.string()).optional(),
    body: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  }),
  response: z
    .object({
      status: z.number().int().min(100).max(599).default(200),
      json: z.unknown().optional(),
      text: z.string().optional(),
      sequence: z.array(z.unknown()).optional(),
      headers: z.record(z.string(), z.string()).optional(),
      delayMs: z.number().int().min(0).max(30_000).default(0),
      abort: z.boolean().default(false),
    })
    .default({ status: 200, delayMs: 0, abort: false }),
  minHits: z.number().int().min(0).default(0),
});

export type HttpMockRuleInput = z.infer<typeof HttpMockRuleSchema>;

export interface HttpMockRule {
  readonly name: string;
  readonly match: {
    readonly url: string;
    readonly method: string;
    readonly query: Readonly<Record<string, string>>;
    readonly body: string | Readonly<Record<string, unknown>> | null;
  };
  readonly response: {
    readonly status: number;
    readonly jsonBody: unknown;
    readonly textBody: string | null;
    readonly sequence: readonly unknown[];
    readonly headers: Readonly<Record<string, string>>;
    readonly delayMs: number;
    readonly abort: boolean;
  };
  readonly minHits: number;
}

export function normalizeMockRules(inputs: readonly HttpMockRuleInput[]): HttpMockRule[] {
  return inputs.map((it, idx) => ({
    name: it.name?.trim() || `rule_${idx}`,
    match: {
      url: it.match.url.trim(),
      method: (it.match.method ?? "").trim().toUpperCase(),
      query: it.match.query ?? {},
      body: it.match.body ?? null,
    },
    response: {
      status: it.response.status,
      jsonBody: it.response.json ?? null,
      textBody: it.response.text ?? null,
      sequence: it.response.sequence ?? [],
      headers: it.response.headers ?? {},
      delayMs: it.response.delayMs,
      abort: it.response.abort,
    },
    minHits: it.minHits,
  }));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function urlMatchesPattern(url: string, pattern: string): boolean {
  const uc = url.trim();
  const pat = pattern.trim();
  if (!uc || !pat) return false;
  if (pat === "*") return true;
  let parsed: URL;
  try {
    parsed = new URL(uc);
  } catch {
    return pat === uc || uc.includes(pat);
  }
  const origin = `${parsed.protocol}//${parsed.host}`;
  const up = parsed.pathname || "/";
  const unq = `${origin}${parsed.pathname}`;
  const unm = `${origin}${up}`;
  const uf = `${origin}${up}${parsed.search}${parsed.hash}`;
  const pq = parsed.search ? `${up}${parsed.search}` : up;

  if (pat.includes("*")) {
    const schemeIdx = pat.indexOf("://");
    const authStart = schemeIdx >= 0 ? schemeIdx + 3 : -1;
    const slashAfterAuth = authStart >= 0 ? pat.indexOf("/", authStart) : -1;
    const authEnd = authStart >= 0 ? (slashAfterAuth >= 0 ? slashAfterAuth : pat.length) : -1;
    const regexStr = pat.replace(/\*\*|\*|[^*]+/g, (token, offset: number) => {
      if (token === "**") return ".*";
      if (token === "*") return authStart >= 0 && offset >= authStart && offset < authEnd ? "[^/]*" : ".*";
      return escapeRegExp(token);
    });
    const rx = new RegExp(`^${regexStr}$`);
    const cands = pat.includes("://")
      ? pat.includes("?")
        ? [uc, uf]
        : [uc, uf, unq, unm]
      : pat.startsWith("/")
        ? pat.includes("?")
          ? [pq]
          : [up, pq]
        : [uc, unq, up];
    return cands.some((c) => rx.test(c));
  }

  if (pat.startsWith("http://") || pat.startsWith("https://")) {
    if (pat.includes("?")) return uc === pat || uf === pat;
    try {
      const pp = new URL(pat);
      return unq === pat || unm === `${pp.protocol}//${pp.host}${pp.pathname || "/"}`;
    } catch {
      return uc === pat;
    }
  }
  if (pat.startsWith("/")) {
    if (pat.includes("?")) return pq === pat || pq.endsWith(pat);
    if (pat === "/") return up === "/";
    const pc = pat.replace(/\/+$/, "");
    const uclean = up.replace(/\/+$/, "") || "/";
    return uclean === pc || uclean.endsWith(pc) || uclean.startsWith(`${pc}/`) || uclean.includes(`${pc}/`);
  }
  return uc.includes(pat);
}

function isJsonSubset(expected: Readonly<Record<string, unknown>>, actual: unknown): boolean {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  const actRec = actual as Record<string, unknown>;
  return Object.entries(expected).every(([k, v]) => {
    if (!(k in actRec)) return false;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return isJsonSubset(v as Record<string, unknown>, actRec[k]);
    }
    return actRec[k] === v || String(actRec[k]) === String(v);
  });
}

function bodyMatches(expected: HttpMockRule["match"]["body"], postData: string): boolean {
  if (expected === null) return true;
  if (typeof expected === "string") return postData.includes(expected);
  try {
    const parsed: unknown = JSON.parse(postData);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return isJsonSubset(expected, parsed);
  } catch {}
  const params = new URLSearchParams(postData);
  return Object.entries(expected).every(([k, v]) => params.getAll(k).includes(String(v)));
}

export function matchHttpMock(
  rules: readonly HttpMockRule[],
  req: { url: string; method: string; postData?: string; preflight?: boolean; requireExplicitMethod?: boolean },
): HttpMockRule | null {
  const rm = (req.method || "GET").trim().toUpperCase();
  let searchParams: URLSearchParams;
  try {
    searchParams = new URL(req.url).searchParams;
  } catch {
    searchParams = new URLSearchParams();
  }
  let best: { rule: HttpMockRule; score: readonly [number, number, number, number] } | null = null;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!;
    if (req.requireExplicitMethod ? rule.match.method !== rm : (rule.match.method && rule.match.method !== rm)) continue;
    if (!urlMatchesPattern(req.url, rule.match.url)) continue;
    const queryEntries = Object.entries(rule.match.query);
    if (!urlQueryMatches(searchParams, rule.match.query)) continue;
    // A preflight carries no body. Only grant it when the rule covers every possible body.
    if (req.preflight && rule.match.body !== null) continue;
    if (!bodyMatches(rule.match.body, req.postData ?? "")) continue;
    const score: readonly [number, number, number, number] = [
      queryEntries.length,
      rule.match.body !== null ? 1 : 0,
      rule.match.url.length,
      -i,
    ];
    if (
      !best ||
      score[0] > best.score[0] ||
      (score[0] === best.score[0] &&
        (score[1] > best.score[1] ||
          (score[1] === best.score[1] &&
            (score[2] > best.score[2] || (score[2] === best.score[2] && score[3] > best.score[3])))))
    ) {
      best = { rule, score };
    }
  }
  return best?.rule ?? null;
}

function formatMockBody(jsonBody: unknown, textBody: string | null): { body: string; contentType: string } {
  if (textBody !== null) return { body: textBody, contentType: "text/plain; charset=utf-8" };
  if (jsonBody !== null && jsonBody !== undefined) {
    return { body: JSON.stringify(jsonBody), contentType: "application/json; charset=utf-8" };
  }
  return { body: "", contentType: "text/plain; charset=utf-8" };
}

export function resolveMockStep(rule: HttpMockRule, hitIndex: number): ResolvedMockStep {
  let status = rule.response.status;
  let delayMs = rule.response.delayMs;
  let abort = rule.response.abort;
  let passthrough = false;
  let headers: Readonly<Record<string, string>> = rule.response.headers;
  let jsonBody = rule.response.jsonBody;
  let textBody = rule.response.textBody;

  if (rule.response.sequence.length > 0) {
    const idx = Math.min(Math.max(0, hitIndex - 1), rule.response.sequence.length - 1);
    const entry = rule.response.sequence[idx];
    const step = parseMockSequenceStep(entry);
    if (step) {
      if (step.delayMs !== undefined) delayMs = step.delayMs;
      if (step.passthrough === true) {
        passthrough = true;
        abort = false;
      } else {
        if (step.status !== undefined) status = step.status;
        if (step.abort !== undefined) abort = step.abort;
        if (step.headers !== undefined) headers = { ...headers, ...step.headers };
        const hasJson = Object.hasOwn(step, "json") && step.json !== undefined;
        const hasText = step.text !== undefined;
        if (hasText) {
          textBody = step.text ?? null;
          jsonBody = null;
        } else if (hasJson) {
          jsonBody = step.json;
          textBody = null;
        }
      }
    } else if (typeof entry === "string") {
      jsonBody = null;
      textBody = entry;
    } else {
      jsonBody = entry;
      textBody = null;
    }
  }

  return { status, delayMs, abort, passthrough, headers, ...formatMockBody(jsonBody, textBody) };
}

export function resolveMockPayload(rule: HttpMockRule, hitIndex: number): { body: string; contentType: string } {
  const { body, contentType } = resolveMockStep(rule, hitIndex);
  return { body, contentType };
}

export function buildFetchPatterns(
  mockRules: readonly HttpMockRule[],
  headerRules: readonly HeaderRule[],
  hasGlobalHeaders: boolean,
): Array<{ urlPattern: string; requestStage: "Request" }> {
  if (!mockRules.length && !headerRules.length) {
    return hasGlobalHeaders ? [{ urlPattern: "*", requestStage: "Request" }] : [];
  }
  if (hasGlobalHeaders) return [{ urlPattern: "*", requestStage: "Request" }];
  const seen = new Set<string>();
  const patterns: Array<{ urlPattern: string; requestStage: "Request" }> = [];
  for (const raw of [...mockRules.map((r) => r.match.url), ...headerRules.flatMap((h) => h.matchPatterns)]) {
    const pat = raw.trim();
    if (!pat || pat === "*" || (!pat.startsWith("http://") && !pat.startsWith("https://") && !pat.startsWith("/"))) {
      return [{ urlPattern: "*", requestStage: "Request" }];
    }
    const collapsed = pat.replace(/\*{2,}/g, "*");
    const cdpPat = `${pat.startsWith("/") ? "*" : ""}${collapsed.endsWith("*") ? collapsed : `${collapsed}*`}`;
    if (!seen.has(cdpPat)) {
      seen.add(cdpPat);
      patterns.push({ urlPattern: cdpPat, requestStage: "Request" });
    }
  }
  return patterns;
}
