import {
  PI_ALL_THINKING_LEVELS, PI_CHAT_MODELS,
  type GoldenCaseEntry, type MentionSources, type PiThinkingLevel,
  type PlatformKind, type SwiftAction, type SwiftSkillDescriptor,
} from "../types";
import { chatPick } from "./chatI18n";
import { buildGoldenCaseSummaryLine, formatGoldenCasePrompt, sortGoldenCasesByPlatform } from "./goldenCases";

export type MentionDomain = "deeplink" | "run" | "device" | "case" | "golden";
export interface MentionCandidate {
  id: string; domain: MentionDomain; domainLabel: string; token: string; title: string; subtitle: string;
  badge?: string | null; insertText?: string | null; platform?: PlatformKind | null; hasWriteAction?: boolean; searchHaystack: string;
}
export interface ActiveMentionTrigger { startIndex: number; endIndex: number; query: string }
export type BuiltinSlashCommandId = "compact" | "new" | "export" | "model" | "think";
export interface BuiltinSlashCommandDef { id: BuiltinSlashCommandId; command: string; label: string; description: string; takesArgument: boolean }
export type SlashMenuItem =
  | { kind: "builtin"; command: BuiltinSlashCommandDef }
  | { kind: "skill"; skill: SwiftSkillDescriptor }
  | { kind: "model_option"; modelId: string; label: string; isCurrent: boolean }
  | { kind: "think_option"; level: PiThinkingLevel; label: string; isCurrent: boolean };
export interface SlashMenuResult { mode: "root" | "model" | "think"; heading: string; items: SlashMenuItem[] }
export type ParsedSlashSubmission =
  | { kind: "action"; action: SwiftAction; toastMessage?: string }
  | { kind: "export" }
  | { kind: "list_models"; availableModels: ReadonlyArray<{ id: string; label: string }> }
  | { kind: "error"; message: string };

const DOMAIN_META: Record<MentionDomain, { label: string; prefix: string; order: number }> = {
  deeplink: { label: "快捷路由", prefix: "deeplink:", order: 0 },
  run: { label: "运行", prefix: "run:", order: 1 },
  device: { label: "设备", prefix: "device:", order: 2 },
  case: { label: "用例", prefix: "case:", order: 3 },
  golden: { label: "黄金用例", prefix: "golden:", order: 4 },
};
const DEVICE_STATUS_LABELS: Record<string, string> = {
  online: "在线",
  offline: "离线",
  paused: "已暂停",
  busy: "运行中",
  running: "运行中",
  idle: "空闲",
  error: "异常",
  connected: "已连接",
  disconnected: "已断开",
};
const PLATFORM_LABELS: Record<string, string> = {
  android: "安卓",
  ios: "iOS",
  harmony: "鸿蒙",
  harmonyos: "鸿蒙",
  web: "网页",
};
const localizeDeviceStatus = (raw?: string | null): string | null => {
  const s = raw?.trim();
  return s ? (DEVICE_STATUS_LABELS[s.toLowerCase()] ?? s) : null;
};
const localizePlatform = (raw?: string | null): string | null => {
  const p = raw?.trim();
  return p ? (PLATFORM_LABELS[p.toLowerCase()] ?? p) : null;
};
const BOUNDARY = new Set(["", " ", "\t", "\n", "\r", "(", "[", "{", "（", "「", "【", ",", "，", ";", "；", ":", "："]);
const VALID_THINK = new Set<string>(PI_ALL_THINKING_LEVELS.map((l) => l.id));

export const BUILTIN_SLASH_COMMANDS: readonly BuiltinSlashCommandDef[] = [
  { id: "compact", command: "/compact", label: "Compact Context", description: "Summarize conversation history to free context window", takesArgument: false },
  { id: "new", command: "/new", label: "New Session", description: "Start a fresh conversation; previous sessions remain in History", takesArgument: false },
  { id: "export", command: "/export", label: "Export Markdown", description: "Download the current conversation transcript as Markdown", takesArgument: false },
  { id: "model", command: "/model", label: "Switch Model", description: "Switch chat model, e.g. /model deepseek-v4.1-flash-1214", takesArgument: true },
  { id: "think", command: "/think", label: "Thinking Level", description: "Set reasoning effort: off / minimal / low / medium / high / xhigh", takesArgument: true },
];

export function buildMentionCandidates(
  sources?: MentionSources | null, goldenCases?: readonly GoldenCaseEntry[] | null, activePlatform?: PlatformKind,
): MentionCandidate[] {
  const out: MentionCandidate[] = [];
  if (sources) {
    (sources.deeplinks ?? []).forEach((it, i) => {
      const name = it?.name?.trim();
      const schema = it?.schema?.trim();
      if (name && schema) {
        out.push({ id: `deeplink:${it.id ?? name}:${i}`, domain: "deeplink", domainLabel: "快捷路由", token: `@deeplink:${name}`, title: name, subtitle: schema, badge: null, searchHaystack: `@deeplink:${name} ${name} ${schema} 快捷路由 deeplink schema`.toLowerCase() });
      }
    });
    (sources.runs ?? []).forEach((it, i) => {
      const runId = it?.runId?.trim();
      if (!runId) return;
      const badge = it.outcome === "inconclusive" ? "无法判定" : it.passed === true || it.outcome === "pass" ? "通过" : it.passed === false || it.outcome === "fail" ? "失败" : null;
      const pLabel = localizePlatform(it.platform);
      const sub = [it.title?.trim(), pLabel].filter(Boolean);
      out.push({ id: `run:${runId}:${i}`, domain: "run", domainLabel: "运行", token: `@run:${runId}`, title: it.title?.trim() || runId, subtitle: sub.length ? `${runId} · ${sub.join(" · ")}` : runId, badge, searchHaystack: `@run:${runId} ${runId} ${it.title ?? ""} ${it.platform ?? ""} ${pLabel ?? ""} run report`.toLowerCase() });
    });
    (sources.devices ?? []).forEach((it, i) => {
      const label = it?.label?.trim() || it?.serial?.trim();
      if (!label) return;
      const serial = it?.serial?.trim() || label;
      const pLabel = localizePlatform(it.platform);
      const statusLabel = localizeDeviceStatus(it.status);
      const subtitle = [pLabel, serial !== label ? serial : null].filter(Boolean).join(" · ") || serial;
      out.push({ id: `device:${serial}:${i}`, domain: "device", domainLabel: "设备", token: `@device:${label}`, title: label, subtitle, badge: statusLabel, searchHaystack: `@device:${label} ${label} ${serial} ${it.platform ?? ""} ${pLabel ?? ""} ${it.status ?? ""} ${statusLabel ?? ""} ${it.kind ?? ""} device`.toLowerCase() });
    });
    (sources.caseFiles ?? []).forEach((it, i) => {
      const p = it?.path?.trim();
      if (!p) return;
      const base = it.name?.trim() || p.split("/").pop() || p;
      const pLabel = localizePlatform(it.platform);
      out.push({ id: `case:${p}:${i}`, domain: "case", domainLabel: "用例", token: `@case:${p}`, title: base, subtitle: p, badge: pLabel, searchHaystack: `@case:${p} ${base} ${p} ${it.platform ?? ""} ${pLabel ?? ""} case`.toLowerCase() });
    });
  }
  if (goldenCases?.length) {
    (activePlatform ? sortGoldenCasesByPlatform(goldenCases, activePlatform) : goldenCases).forEach((e, i) => {
      const id = e?.id?.trim();
      if (!id) return;
      const pLabel = localizePlatform(e.platform) ?? e.platform;
      const summary = buildGoldenCaseSummaryLine(e);
      out.push({
        id: `golden:${id}:${i}`, domain: "golden", domainLabel: "黄金用例", token: `@golden:${id}`, title: e.title || id,
        subtitle: e.title && e.title !== id ? `${e.title}${summary ? ` · ${summary}` : ""}` : summary,
        badge: e.hasWriteAction ? `${pLabel} · 写操作` : pLabel, insertText: formatGoldenCasePrompt(e),
        platform: e.platform, hasWriteAction: Boolean(e.hasWriteAction),
        searchHaystack: `@golden:${id} ${id} ${e.title} ${e.platform} ${pLabel} ${e.domain ?? ""} ${e.tier} ${summary} golden`.toLowerCase(),
      });
    });
  }
  return out;
}

function subseqScore(q: string, target: string): number {
  if (!q) return 0;
  let qi = 0;
  let run = 0;
  let maxRun = 0;
  let bnd = 0;
  let first = -1;
  for (let ti = 0; ti < target.length && qi < q.length; ti++) {
    if (target[ti] === q[qi]) {
      if (first < 0) first = ti;
      maxRun = Math.max(maxRun, ++run);
      if (ti === 0 || "/_- :".includes(target[ti - 1]!)) bnd++;
      qi++;
    } else run = 0;
  }
  return qi < q.length ? -1 : 40 + maxRun * 10 + bnd * 8 - Math.min(first, 30);
}

export function scoreMentionCandidate(query: string, c: MentionCandidate): number {
  const q = query.trim().toLowerCase();
  const pen = DOMAIN_META[c.domain].order * 2;
  if (!q) return 100 - pen;
  const tok = c.token.slice(1).toLowerCase();
  const title = c.title.toLowerCase();
  const sub = c.subtitle.toLowerCase();
  const colon = q.indexOf(":");
  if (colon > 0) {
    const pfx = q.slice(0, colon + 1);
    const rest = q.slice(colon + 1);
    const exp = DOMAIN_META[c.domain].prefix;
    if (exp.startsWith(pfx) || pfx === exp) {
      if (!rest) return 260 - pen;
      const val = tok.slice(exp.length);
      if (val === rest || title === rest) return 420;
      if (val.startsWith(rest) || title.startsWith(rest)) return 360;
      for (const [s, b] of [[val, 310], [title, 280], [sub, 240]] as const) {
        const i = s.indexOf(rest);
        if (i >= 0) return b - Math.min(i, 30);
      }
      const f = Math.max(subseqScore(rest, val), subseqScore(rest, title), subseqScore(rest, sub));
      return f >= 0 ? 180 + f : -1;
    }
    if (["deeplink:", "run:", "device:", "case:", "golden:"].includes(pfx)) return -1;
  }
  if (tok === q || title === q) return 400 - pen;
  if (title.startsWith(q) || tok.startsWith(q)) return 340 - pen;
  for (const [s, b] of [[title, 280], [tok, 250], [sub, 200]] as const) {
    const i = s.indexOf(q);
    if (i >= 0) return b - Math.min(i, 40) - pen;
  }
  for (const [s, b] of [[title, 140], [tok, 110], [sub, 80]] as const) {
    const f = subseqScore(q, s);
    if (f >= 0) return b + f - pen;
  }
  return -1;
}

export function searchMentions(
  sources: MentionSources | null | undefined, query: string, limit = 24,
  goldenCases?: readonly GoldenCaseEntry[] | null, activePlatform?: PlatformKind,
): MentionCandidate[] {
  return buildMentionCandidates(sources, goldenCases, activePlatform)
    .map((item, idx) => {
      const b = scoreMentionCandidate(query, item);
      const boost = activePlatform && item.domain === "golden" && item.platform === activePlatform ? 6 : 0;
      return { item, score: b >= 0 ? b + boost : -1, idx };
    })
    .filter((x) => x.score >= 0)
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
    .slice(0, Math.max(1, limit))
    .map((x) => x.item);
}

export function detectMentionTrigger(text: string, caret: number): ActiveMentionTrigger | null {
  if (typeof text !== "string" || caret <= 0 || caret > text.length) return null;
  for (let i = caret - 1; i >= 0; i--) {
    const ch = text[i]!;
    if (ch === "@") {
      if (!BOUNDARY.has(i === 0 ? "" : text[i - 1]!)) return null;
      const query = text.slice(i + 1, caret);
      return /\s/.test(query) ? null : { startIndex: i, endIndex: caret, query };
    }
    if (/\s/.test(ch)) return null;
  }
  return null;
}

export function insertMentionToken(text: string, tr: ActiveMentionTrigger, token: string): { nextText: string; nextCaret: number } {
  const before = text.slice(0, tr.startIndex);
  const after = text.slice(tr.endIndex);
  const sp = !after.length || !/^\s/.test(after);
  const ins = sp ? `${token} ` : token;
  const nextText = `${before}${ins}${after}`;
  return { nextText, nextCaret: Math.min(before.length + ins.length + (sp ? 0 : 1), nextText.length) };
}

export function resolveMentionInsertion(text: string, tr: ActiveMentionTrigger, c: MentionCandidate): { nextText: string; nextCaret: number } {
  if (c.domain === "golden" && c.insertText?.trim() && !text.slice(0, tr.startIndex).trim() && !text.slice(tr.endIndex).trim()) {
    const p = c.insertText.trim();
    return { nextText: p, nextCaret: p.length };
  }
  return insertMentionToken(text, tr, c.token);
}

export function getSlashMenuItems(
  draft: string, skills: readonly SwiftSkillDescriptor[],
  opts?: { currentModel?: string; currentThinkingLevel?: PiThinkingLevel; availableModels?: ReadonlyArray<{ id: string; label: string }>; manualOpen?: boolean },
): SlashMenuResult | null {
  const models = opts?.availableModels ?? PI_CHAT_MODELS;
  const curM = opts?.currentModel ?? "";
  const curT = opts?.currentThinkingLevel ?? "medium";
  if (!draft.startsWith("/")) {
    return opts?.manualOpen ? {
      mode: "root", heading: chatPick("Commands & Skills", "命令与技能"),
      items: [
        ...BUILTIN_SLASH_COMMANDS.map((command): SlashMenuItem => ({ kind: "builtin", command })),
        ...skills.map((skill): SlashMenuItem => ({ kind: "skill", skill })),
      ],
    } : null;
  }
  const mArg = !draft.includes("\n") ? /^\/model\s+(.*)$/i.exec(draft) : null;
  if (mArg) {
    const q = mArg[1].trim().toLowerCase();
    return {
      mode: "model", heading: chatPick("Select model", "选择对话模型"),
      items: models.filter((m) => !q || m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q))
        .map((m) => ({ kind: "model_option", modelId: m.id, label: m.label, isCurrent: m.id === curM })),
    };
  }
  const tArg = !draft.includes("\n") ? /^\/think\s+(.*)$/i.exec(draft) : null;
  if (tArg) {
    const q = tArg[1].trim().toLowerCase();
    return {
      mode: "think", heading: chatPick("Select reasoning effort", "选择思考强度"),
      items: PI_ALL_THINKING_LEVELS.filter((l) => !q || l.id.toLowerCase().includes(q) || l.label.toLowerCase().includes(q))
        .map((l) => ({ kind: "think_option", level: l.id, label: l.label, isCurrent: l.id === curT })),
    };
  }
  if (/\s/.test(draft)) return null;
  const q = draft.slice(1).toLowerCase();
  return {
    mode: "root", heading: chatPick("Commands & Skills", "命令与技能"),
    items: [
      ...BUILTIN_SLASH_COMMANDS.filter((c) => !q || `${c.id} ${c.label} ${c.description}`.toLowerCase().includes(q)).map((command): SlashMenuItem => ({ kind: "builtin", command })),
      ...skills.filter((s) => !q || `${s.name} ${s.description} ${s.command}`.toLowerCase().includes(q)).map((skill): SlashMenuItem => ({ kind: "skill", skill })),
    ],
  };
}

export function parseSlashCommandSubmission(
  raw: string, models: ReadonlyArray<{ id: string; label: string }> = PI_CHAT_MODELS,
): ParsedSlashSubmission | null {
  const t = raw.trim();
  if (!t.startsWith("/") || /^\/skill:/i.test(t)) return null;
  const sp = t.search(/\s/);
  const head = (sp >= 0 ? t.slice(1, sp) : t.slice(1)).toLowerCase();
  const arg = sp >= 0 ? t.slice(sp).trim() : "";
  if (head === "compact") return { kind: "action", action: { type: "compactContext" } };
  if (head === "new") return { kind: "action", action: { type: "newSession" } };
  if (head === "export") return { kind: "export" };
  if (head === "model") {
    if (!arg) return { kind: "list_models", availableModels: models };
    const exact = models.find((m) => m.id.toLowerCase() === arg.toLowerCase() || m.label.toLowerCase() === arg.toLowerCase());
    return {
      kind: "action",
      action: { type: "setModel", model: exact ? exact.id : arg },
      toastMessage: chatPick(`Switched model to ${exact?.label ?? arg}`, `已请求切换模型为 ${exact?.label ?? arg}`),
    };
  }
  if (head === "think") {
    const n = arg.toLowerCase();
    return n && VALID_THINK.has(n)
      ? { kind: "action", action: { type: "setThinkingLevel", level: n as PiThinkingLevel } }
      : {
          kind: "error",
          message: chatPick(
            `Unsupported reasoning effort "${arg || "(empty)"}". Choose: off / minimal / low / medium / high / xhigh / max`,
            `不支持的思考强度 "${arg || "(空)"}"，可选：off / minimal / low / medium / high / xhigh / max`,
          ),
        };
  }
  return null;
}
