import { chatPick } from "../lib/chatI18n";

export type CalloutTone = "success" | "warn" | "danger" | "info";
export type StatusTone = "pass" | "fail" | "warn" | "muted";
export interface ReportMeta {
  url: string;
  runId: string;
  isLocal: boolean;
  label: string;
}

const LOCAL_REPORT_RE =
  /^(?:https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?|https?:\/\/[^/\s]+)?(\/(?:runs|api\/v1\/reports)\/[^/\s]+\/([^/\s?#]+)(?:\/report\.html)?(?:[?#][^\s]*)?)$/i;
const LOCAL_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i;
const REPORT_API_RE = /\/api\/v1\/reports\/([^/\s?#]+)(?:\/artifacts\/report\.html)?/i;

export function isLocalReportUrl(url: string): boolean {
  return (
    url.startsWith("/runs/") ||
    url.startsWith("/api/v1/reports/") ||
    LOCAL_ORIGIN_RE.test(url) ||
    (typeof window !== "undefined" &&
      Boolean(
        window.location?.origin &&
          window.location.origin !== "null" &&
          url.startsWith(`${window.location.origin}/`),
      ))
  );
}

export function trimUrlPunct(raw: string): { url: string; trailing: string } {
  let url = raw;
  let trailing = "";
  while (url.length > 0 && /[。，、；！？.,;!?）)\]】」』"']$/.test(url)) {
    const ch = url[url.length - 1]!;
    if (ch === ")" && (url.match(/\(/g)?.length ?? 0) >= (url.match(/\)/g)?.length ?? 0)) break;
    trailing = ch + trailing;
    url = url.slice(0, -1);
  }
  return { url, trailing };
}

export function extractReportMeta(rawUrl: string, customLabel?: string): ReportMeta | undefined {
  const { url } = trimUrlPunct(rawUrl.trim());
  const apiMatch = url.match(REPORT_API_RE);
  if (apiMatch?.[1] && isLocalReportUrl(url)) {
    return { url, runId: decodeURIComponent(apiMatch[1]), isLocal: true, label: customLabel?.trim() || chatPick("View Report", "查看报告") };
  }
  const local = url.match(LOCAL_REPORT_RE);
  if (local?.[2] && isLocalReportUrl(url)) {
    return { url, runId: local[2], isLocal: true, label: customLabel?.trim() || chatPick("View Report", "查看报告") };
  }
  return undefined;
}
