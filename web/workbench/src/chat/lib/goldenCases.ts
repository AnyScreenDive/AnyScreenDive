import type { GoldenCaseEntry, GoldenCaseTier, PlatformKind } from "../types";

export const GOLDEN_PLATFORM_ORDER: readonly PlatformKind[] = ["android", "ios", "harmony", "web"];
export const GOLDEN_PLATFORM_LABELS: Record<PlatformKind, string> = {
  android: "Android",
  ios: "iOS",
  harmony: "HarmonyOS",
  web: "Web",
};
const WRITE_RE = /\b(?:has_write_action|hasWriteAction)\s*[:=]\s*(?:true|1|yes)\b/i;

export function normalizeGoldenPlatform(raw?: string | null): PlatformKind {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return v === "ios" || v === "iphone" || v === "ipad"
    ? "ios"
    : v === "harmony" || v === "harmonyos" || v === "ohos"
      ? "harmony"
      : v === "web" || v === "browser" || v === "chrome"
        ? "web"
        : "android";
}

export const normalizeGoldenTier = (raw?: string | null): GoldenCaseTier =>
  typeof raw === "string" &&
  ["web_golden", "web-golden", "golden"].includes(raw.trim().toLowerCase())
    ? "web_golden"
    : "evergreen";

export function formatGoldenCasePrompt(
  entry: Pick<GoldenCaseEntry, "prompt" | "hasWriteAction">,
): string {
  if (typeof entry.prompt !== "string") return "";
  const body = entry.prompt.replace(/^\s*\n+|\n+\s*$/g, "").trim();
  if (!body) return "";
  if (entry.hasWriteAction === true && !WRITE_RE.test(body)) {
    const m = /^(前置配置[:：][ \t]*\n)/.exec(body);
    return m
      ? `${m[1]}- has_write_action: true\n${body.slice(m[1].length)}`
      : `- has_write_action: true\n${body}`;
  }
  return body;
}

export function buildGoldenCaseSummaryLine(
  entry: Pick<GoldenCaseEntry, "summary" | "prompt" | "domain">,
): string {
  if (typeof entry.summary === "string" && entry.summary.trim()) return entry.summary.trim();
  const prompt = formatGoldenCasePrompt(entry);
  if (!prompt) return entry.domain?.trim() || "";
  const lines = prompt
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(前置配置|执行步骤)[:：]?$/.test(l));
  const pick = lines.find((l) => /^\d+[.、]/.test(l)) ?? lines[0] ?? "";
  return pick.length > 84 ? `${pick.slice(0, 83)}…` : pick;
}

export function sortGoldenCasesByPlatform(
  cases: readonly GoldenCaseEntry[],
  activePlatform: PlatformKind,
): GoldenCaseEntry[] {
  return cases
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const ac = a.item.platform === activePlatform ? 0 : 1,
        bc = b.item.platform === activePlatform ? 0 : 1;
      if (ac !== bc) return ac - bc;
      if (a.item.platform !== b.item.platform)
        return (
          GOLDEN_PLATFORM_ORDER.indexOf(a.item.platform) -
          GOLDEN_PLATFORM_ORDER.indexOf(b.item.platform)
        );
      const at = a.item.tier === "evergreen" ? 0 : 1,
        bt = b.item.tier === "evergreen" ? 0 : 1;
      return at !== bt ? at - bt : a.idx - b.idx;
    })
    .map((x) => x.item);
}
