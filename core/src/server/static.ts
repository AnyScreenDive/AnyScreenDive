import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

export type StaticSecurityMode = "default" | "untrusted" | "report";

export interface StaticServeOptions {
  readonly immutable?: boolean;
  readonly directoryIndex?: string;
  readonly canonicalRoot?: string;
  readonly resolvedPath?: string;
  readonly securityMode?: StaticSecurityMode;
  readonly reportDepth?: 1 | 2;
  readonly reportViewerJsPath?: string;
}

const ATTACHMENT_EXTS = new Set([".html", ".htm", ".js", ".mjs", ".svg"]);
const MAX_REPORT_HTML_NONCE_BYTES = 32 * 1024 * 1024;
const UNTRUSTED_CSP = "sandbox; default-src 'none'";
const VIEWER_SCRIPT_TAG_RE = /<script\b([^>]*\bdata-asd-viewer=["']1["'][^>]*)>/gi;
const VIEWER_CLOSE_SCRIPT_RE = /<\/script\s*>/i;
const VIEWER_BOOTSTRAP_LINE_RE = /^window\.__[A-Z0-9_]+__\s*=\s*[^\n;]+;\s*$/;
const VIEWER_BUNDLE_START_RE = /^(?:"use strict"|'use strict'|var\s+__|\(\s*\(\s*\)\s*=>|\(\s*function\b|!\s*function\b)/;
const MAX_VIEWER_JS_CACHE_ENTRIES = 8;
const viewerJsCache = new Map<string, { mtimeMs: number; size: number; content: string }>();

function defaultReportViewerJsCandidates(): string[] {
  const candidates: string[] = [];
  const resDir = process.env.ANYSCREENDIVE_RESOURCES_DIR?.trim();
  if (resDir) {
    candidates.push(
      path.join(resDir, "web", "workbench", "dist", "report-viewer.js"),
      path.join(resDir, "web", "workbench", "report-viewer.js"),
      path.join(resDir, "report-viewer.js"),
    );
  }
  const hereDir = path.dirname(fileURLToPath(import.meta.url));
  candidates.push(
    path.resolve(hereDir, "..", "..", "..", "web", "workbench", "dist", "report-viewer.js"),
    path.resolve(hereDir, "..", "..", "web", "workbench", "dist", "report-viewer.js"),
  );
  return candidates;
}

async function loadLatestReportViewerJs(explicitPath?: string): Promise<string | null> {
  const candidates = explicitPath ? [explicitPath] : defaultReportViewerJsCandidates();
  for (const candidate of candidates) {
    const info = await statRegularFile(candidate);
    if (!info) continue;
    const cached = viewerJsCache.get(candidate);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.content;
    }
    try {
      const content = await readFile(candidate, "utf8");
      if (!content.trim()) continue;
      if (viewerJsCache.size >= MAX_VIEWER_JS_CACHE_ENTRIES) viewerJsCache.clear();
      viewerJsCache.set(candidate, { mtimeMs: info.mtimeMs, size: info.size, content });
      return content;
    } catch {
      continue;
    }
  }
  return null;
}

function upgradeViewerScriptBody(scriptBody: string, latestViewerJs: string): string | null {
  if (!scriptBody.includes("window.__SKYDIVE_REPORT_DATA__")) return null;
  const lines = scriptBody.split(/\r?\n/);
  const bootstrapLines: string[] = [];
  let idx = 0;
  while (idx < lines.length) {
    const trimmed = lines[idx]!.trim();
    if (!trimmed) {
      idx += 1;
      continue;
    }
    if (VIEWER_BOOTSTRAP_LINE_RE.test(trimmed)) {
      bootstrapLines.push(trimmed);
      idx += 1;
      continue;
    }
    break;
  }
  if (!bootstrapLines.some((line) => line.startsWith("window.__SKYDIVE_REPORT_DATA__"))) return null;
  const remainder = lines.slice(idx).join("\n").trim();
  if (remainder && !VIEWER_BUNDLE_START_RE.test(remainder)) return null;
  const safeJs = latestViewerJs.replace(/<\/script/gi, "<\\/script");
  return `${bootstrapLines.join("\n")}\n${safeJs}`;
}

function isValidReportHtmlPath(relativePath: string, depth: 1 | 2): boolean {
  if (relativePath.includes("\0")) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(relativePath);
  } catch {
    return false;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return false;
  const normalized = path.posix.normalize(decoded.replace(/^\/+/, ""));
  if (!normalized || normalized.startsWith("..") || path.posix.isAbsolute(normalized)) return false;
  const parts = normalized.split("/");
  if (depth === 1) {
    return parts.length === 1 && parts[0]!.toLowerCase() === "report.html";
  }
  return (
    parts.length === 2 &&
    parts[0]!.length > 0 &&
    parts[0] !== "." &&
    parts[0] !== ".." &&
    parts[1]!.toLowerCase() === "report.html"
  );
}

/** Inject a CSP nonce strictly into the single inline `<script data-asd-viewer="1">` tag, optionally upgrading its viewer bundle. */
function injectReportScriptNonce(html: string, nonce: string, latestViewerJs: string | null): string | null {
  const matches = [...html.matchAll(VIEWER_SCRIPT_TAG_RE)];
  if (matches.length !== 1) return null;
  const [full, attrs = ""] = matches[0]!;
  if (/\bsrc\s*=/i.test(attrs) || /\btype\s*=\s*["']application\/json["']/i.test(attrs)) {
    return null;
  }
  const openTag = /\bnonce\s*=/i.test(attrs) ? full : `<script nonce="${nonce}"${attrs}>`;
  const idx = matches[0]!.index;
  if (idx === undefined) return null;
  const bodyStart = idx + full.length;
  if (latestViewerJs) {
    const closeMatch = VIEWER_CLOSE_SCRIPT_RE.exec(html.slice(bodyStart));
    if (closeMatch) {
      const bodyEnd = bodyStart + closeMatch.index;
      const upgradedBody = upgradeViewerScriptBody(html.slice(bodyStart, bodyEnd), latestViewerJs);
      if (upgradedBody !== null) {
        return `${html.slice(0, idx)}${openTag}${upgradedBody}${html.slice(bodyEnd)}`;
      }
    }
  }
  return `${html.slice(0, idx)}${openTag}${html.slice(bodyStart)}`;
}

function buildSecurityHeaders(filePath: string, mode: StaticSecurityMode): Record<string, string> {
  const headers: Record<string, string> = { "X-Content-Type-Options": "nosniff" };
  if (mode === "untrusted" || mode === "report") {
    headers["Content-Security-Policy"] = UNTRUSTED_CSP;
    if (ATTACHMENT_EXTS.has(path.extname(filePath).toLowerCase())) {
      headers["Content-Disposition"] = "attachment";
    }
  }
  return headers;
}

const MIME_BY_EXT = new Map<string, string>([
  [".html", "text/html; charset=utf-8"],
  [".htm", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".jsonl", "application/x-ndjson; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".log", "text/plain; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".webmanifest", "application/manifest+json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".wasm", "application/wasm"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
  [".m4v", "video/mp4"],
]);

function mimeTypeForPath(filePath: string): string {
  return MIME_BY_EXT.get(path.extname(filePath).toLowerCase()) ?? "application/octet-stream";
}

function isContained(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveUnder(rootDir: string, rel: string): string | null {
  if (rel.includes("\0")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const root = path.resolve(rootDir);
  const target = path.resolve(root, decoded.replace(/^\/+/, ""));
  return isContained(root, target) ? target : null;
}

async function statRegularFile(filePath: string) {
  try {
    const info = await stat(filePath);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

async function safeRealPath(canonicalRoot: string, candidate: string): Promise<string | null> {
  const real = await realpath(candidate).catch(() => null);
  return real && isContained(canonicalRoot, real) ? real : null;
}

function etagFor(size: number, mtimeMs: number, encoding: "br" | "gzip" | null): string {
  const suffix = encoding ? `-${encoding}` : "";
  return `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}${suffix}"`;
}

function parseByteRange(header: string, total: number): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if ((!rawStart && !rawEnd) || total === 0) return "unsatisfiable";
  const start = rawStart ? Number.parseInt(rawStart, 10) : Math.max(0, total - Number.parseInt(rawEnd!, 10));
  const end = rawStart && rawEnd ? Math.min(Number.parseInt(rawEnd, 10), total - 1) : total - 1;
  if (!rawStart && !(Number.parseInt(rawEnd!, 10) > 0)) return "unsatisfiable";
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
    return "unsatisfiable";
  }
  return { start, end };
}

function matchesIfRange(header: string, etag: string, mtimeMs: number): boolean {
  const trimmed = header.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('"') || /^W\/"/i.test(trimmed)) {
    return !/^W\//i.test(trimmed) && trimmed === etag;
  }
  const parsedMs = Date.parse(trimmed);
  return Number.isFinite(parsedMs) && parsedMs >= Math.floor(mtimeMs / 1000) * 1000;
}

export async function serveStaticFile(
  req: Request,
  rootDir: string,
  relativePath: string,
  opts: StaticServeOptions = {},
): Promise<Response> {
  const method = req.method.toUpperCase();
  const securityMode: StaticSecurityMode = opts.securityMode ?? "default";
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { "X-Content-Type-Options": "nosniff" },
    });
  }

  let target = opts.resolvedPath ?? resolveUnder(rootDir, relativePath);
  if (!target) {
    return new Response("Forbidden", { status: 403, headers: { "X-Content-Type-Options": "nosniff" } });
  }

  const canonicalRoot = opts.canonicalRoot ?? (await realpath(rootDir).catch(() => null));
  if (!canonicalRoot) {
    return new Response("Not Found", { status: 404, headers: { "X-Content-Type-Options": "nosniff" } });
  }

  let realTarget = opts.resolvedPath && isContained(canonicalRoot, opts.resolvedPath) ? opts.resolvedPath : null;
  let fileStat = await statRegularFile(realTarget ?? target);
  if (!fileStat && opts.directoryIndex) {
    const idxTarget = resolveUnder(rootDir, path.posix.join(relativePath.replace(/^\/+/, ""), opts.directoryIndex));
    let idxStat = idxTarget ? await statRegularFile(idxTarget) : null;
    let resolvedIdx = idxTarget;
    if (!idxStat) {
      resolvedIdx = resolveUnder(rootDir, opts.directoryIndex);
      idxStat = resolvedIdx ? await statRegularFile(resolvedIdx) : null;
    }
    if (resolvedIdx && idxStat) {
      target = resolvedIdx;
      fileStat = idxStat;
      realTarget = null;
    }
  }
  if (!fileStat) {
    return new Response("Not Found", { status: 404, headers: { "X-Content-Type-Options": "nosniff" } });
  }

  realTarget ??= await safeRealPath(canonicalRoot, target);
  if (!realTarget) {
    return new Response("Forbidden", { status: 403, headers: { "X-Content-Type-Options": "nosniff" } });
  }

  const mime = mimeTypeForPath(target);
  const isReportHtml =
    securityMode === "report" &&
    isValidReportHtmlPath(relativePath, opts.reportDepth ?? 1) &&
    path.basename(target).toLowerCase() === "report.html" &&
    fileStat.size <= MAX_REPORT_HTML_NONCE_BYTES;
  if (isReportHtml) {
    const [rawHtml, latestViewerJs] = await Promise.all([
      readFile(realTarget, "utf8"),
      loadLatestReportViewerJs(opts.reportViewerJsPath),
    ]);
    const nonce = randomBytes(16).toString("base64");
    const body = injectReportScriptNonce(rawHtml, nonce, latestViewerJs);
    if (body !== null) {
      const bytes = Buffer.byteLength(body, "utf8");
      return new Response(method === "HEAD" ? null : body, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": String(bytes),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "X-Frame-Options": "SAMEORIGIN",
          "Content-Security-Policy":
            `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; ` +
            "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' blob:; " +
            "base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
        },
      });
    }
  }

  const secHeaders = buildSecurityHeaders(target, securityMode);
  const cacheControl =
    opts.immutable && !mime.startsWith("text/html") ? "public, max-age=31536000, immutable" : "no-cache";
  const rawEtag = etagFor(fileStat.size, fileStat.mtimeMs, null);
  const streamBody = (filePath: string, range?: { start: number; end: number }) =>
    method === "HEAD" ? null : (Readable.toWeb(createReadStream(filePath, range)) as ReadableStream);

  const rangeHeader = req.headers.get("range");
  const ifRangeHeader = req.headers.get("if-range");
  if (rangeHeader && (!ifRangeHeader || matchesIfRange(ifRangeHeader, rawEtag, fileStat.mtimeMs))) {
    const range = parseByteRange(rangeHeader, fileStat.size);
    if (range === "unsatisfiable") {
      return new Response(null, {
        status: 416,
        headers: {
          ...secHeaders,
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes */${fileStat.size}`,
          ETag: rawEtag,
        },
      });
    }
    if (range) {
      return new Response(streamBody(realTarget, range), {
        status: 206,
        headers: {
          ...secHeaders,
          "Content-Type": mime,
          "Content-Length": String(range.end - range.start + 1),
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${range.start}-${range.end}/${fileStat.size}`,
          "Cache-Control": cacheControl,
          ETag: rawEtag,
        },
      });
    }
  }

  let servePath = realTarget;
  let serveStat = fileStat;
  let encoding: "br" | "gzip" | null = null;
  const acceptEncoding = (req.headers.get("accept-encoding") ?? "").toLowerCase();
  for (const [name, ext] of [
    ["br", ".br"],
    ["gzip", ".gz"],
  ] as const) {
    if (!acceptEncoding.includes(name)) continue;
    const compStat = await statRegularFile(`${target}${ext}`);
    const compReal = compStat ? await safeRealPath(canonicalRoot, `${target}${ext}`) : null;
    if (compStat && compReal) {
      servePath = compReal;
      serveStat = compStat;
      encoding = name;
      break;
    }
  }

  const etag = etagFor(serveStat.size, serveStat.mtimeMs, encoding);
  const headers: Record<string, string> = {
    ...secHeaders,
    "Content-Type": mime,
    "Content-Length": String(serveStat.size),
    "Cache-Control": cacheControl,
    ETag: etag,
    Vary: "Accept-Encoding",
    ...(encoding ? { "Content-Encoding": encoding } : { "Accept-Ranges": "bytes" }),
  };
  if (req.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(streamBody(servePath), { status: 200, headers });
}
