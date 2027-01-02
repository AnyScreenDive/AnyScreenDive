import { ACTIVE_STAGES, L, M, type Rec, type ReportLang, STAGES, isEn } from "./store.ts";

const BUDGET_EXHAUSTED_RE = /\bwall_budget_exceeded\b|\bBUDGET_EXHAUSTED\b|wall[_\s-]*budget\s*(?:exhausted|exceeded)/i;

export function formatReportBudgetReason(raw: string, lang?: ReportLang): string {
  const text = raw.trim();
  if (!text || !BUDGET_EXHAUSTED_RE.test(text)) return text;
  const pick = (en: string, zh: string) => (lang ? (lang === "en" ? en : zh) : L(en, zh));
  if (/\bsplitter\b/i.test(text)) return pick("Task planning time budget reached", "任务规划阶段耗时达到预算上限");
  if (/\breplan\b/i.test(text)) return pick("Re-planning time budget reached", "重新规划阶段耗时达到预算上限");
  if (/\baudit\b/i.test(text)) return pick("Verification time budget reached", "断言核验阶段耗时达到预算上限");
  if (/\b(?:fast\s+action|reflection)\b/i.test(text)) return pick("Step reasoning time budget reached", "步骤推理耗时达到预算上限");
  return pick("Execution time budget reached", "执行总耗时达到预算上限");
}

const STATUS_ZH: Record<string, string> = {
  pass: "通过", fail: "失败", impossible: "无法判定", inconclusive: "无法判定",
  skipped: "已重规划", timeout: "超时", max_steps: "达步数上限", error: "异常",
};
const STATUS_EN: Record<string, string> = {
  pass: "Pass", fail: "Fail", impossible: "Inconclusive", inconclusive: "Inconclusive",
  skipped: "Replanned", timeout: "Timeout", max_steps: "Max steps", error: "Error",
};
const STATUS_EN_FROM_ZH: Record<string, string> = {
  通过: "Pass", 失败: "Fail", 无法判定: "Inconclusive", 已重规划: "Replanned",
  超时: "Timeout", 达步数上限: "Max steps", 异常: "Error",
  补跑通过: "Retry passed", 复核确认通过: "Confirmed pass", 复核通过: "Reviewed pass",
  补跑未通过: "Retry failed", 复核确认失败: "Confirmed fail",
  重规划中断: "Replanned interrupt", 启动中断: "Startup interrupt", 执行中断: "Interrupted",
};
const STATUS_ZH_FROM_EN: Record<string, string> = Object.fromEntries(
  Object.entries(STATUS_EN_FROM_ZH).map(([zh, en]) => [en, zh]),
);
const BADGE_EN_FROM_ZH: Record<string, string> = {
  悬停: "Hover", 点击: "Click", 双击: "Double-click", 右键: "Right-click", 长按: "Long-press",
  滚动: "Scroll", 滑动: "Swipe", 输入: "Type", 按键: "Key", 等待: "Wait",
  调整: "Adjust", 完成: "Done", 操作: "Action", 补跑操作: "Retry action",
};
const FILM_EN_FROM_ZH: Record<string, string> = {
  阶段起始: "Stage start", 阶段结束: "Stage end", 终态画面: "Settled frame",
};
const PI_DISP_EN: Record<string, string> = {
  confirm_pass: "Confirmed pass", override_pass: "Override pass", retry_passed: "Retry passed",
  confirm_fail: "Confirmed fail", confirm_inconclusive: "Inconclusive", retry_failed: "Retry failed",
};
const PI_DISP_ZH: Record<string, string> = {
  confirm_pass: "确认通过", override_pass: "复核改判通过", retry_passed: "补跑通过",
  confirm_fail: "确认失败", confirm_inconclusive: "无法判定", retry_failed: "补跑仍未通过",
};
const TOOL_EN_MAP: Record<string, string> = {
  open_url: "Open target URL", get_app_context: "Read app context",
};

const pick = (enVal: unknown, zhVal: unknown, fallback = ""): string => {
  const en = String(enVal ?? "").trim();
  const zh = String(zhVal ?? "").trim();
  return (isEn() ? en || zh : zh || en) || fallback;
};

export const statusLabel = (key: string): string =>
  (isEn() ? STATUS_EN[key] : STATUS_ZH[key]) ?? key;

export function stageStatusLabel(st?: Rec | null): string {
  if (!st) return "";
  const rawZh = String(st.status_label || "").trim();
  const rawEn = String(st.statusLabelEn || "").trim();
  if (isEn()) {
    return rawEn || STATUS_EN_FROM_ZH[rawZh] || STATUS_EN[String(st.status || "")] || rawZh || statusLabel(String(st.status || ""));
  }
  return rawZh || STATUS_ZH_FROM_EN[rawEn] || STATUS_ZH[String(st.status || "")] || rawEn || statusLabel(String(st.status || ""));
}

export const stageTitle = (st?: Rec | null): string => {
  if (!st) return "";
  const zh = String(st.goal || st.title || "").replace(/\s+/g, " ").trim();
  const en = String(st.titleEn || "").replace(/\s+/g, " ").trim();
  if (isEn()) {
    if (en && /^Stage \d+$/i.test(en) && /^阶段 \d+$/.test(zh)) return en;
    return en && (!zh || zh === String(st.title || "").trim()) ? en : zh || en;
  }
  return zh || en;
};

export const stageSummary = (st?: Rec | null): string =>
  pick(st?.summaryEn, st?.summary);

export function stageSegmentLabel(st?: Rec | null): string {
  const idx = Number(st?.segment_index || 1);
  if (idx <= 1) return "";
  const lbl = pick(st?.segmentLabelEn, st?.segment_label);
  const auto = new RegExp(`^(?:续段|Segment)\\s+${idx}$`, "i").test(lbl);
  if (isEn()) return lbl && !auto ? `Seg ${idx} · ${lbl} · ` : `Seg ${idx} · `;
  return lbl && !auto ? `续段 ${idx} · ${lbl} · ` : `续段 ${idx} · `;
}

export const metaTitle = (meta: Rec): string =>
  pick(meta.titleEn, meta.title);

export const metaPlatformLabel = (meta: Rec): string =>
  pick(meta.platformLabelEn, meta.platform_label, String(meta.platform || "").toUpperCase());

export const metaFatalError = (meta: Rec): string =>
  pick(meta.fatalErrorEn, meta.fatal_error);

export const metaGoal = (meta: Rec): string =>
  pick(meta.goalEn, meta.goal);

export const toolLabel = (t: Rec): string =>
  pick(t.toolEn, t.tool || TOOL_EN_MAP[String(t.raw_tool || "")], String(t.raw_tool || ""));

export const videoSourceLabel = (vs?: Rec | null): string => {
  if (!vs) return "";
  if (isEn()) {
    if (vs.labelEn) return String(vs.labelEn);
    const raw = String(vs.label || "").trim();
    if (raw === "初次录屏") return "Primary recording";
    if (raw === "第 1 段 · 主录屏") return "Segment 1 · Primary";
    if (raw === "补跑录屏") return "Retry clip";
    const segM = raw.match(/^续段\s+(\d+)(?:\s*·\s*(.+))?$/);
    if (segM) return segM[2] ? `Seg ${segM[1]} · ${segM[2]}` : `Segment ${segM[1]}`;
    const rtM = raw.match(/^(.+?)\s*补跑(?:录屏)?(?:\s*#(\d+))?$/);
    if (rtM) return `${rtM[1].replace(/、/g, ", ")} retry${rtM[2] ? ` #${rtM[2]}` : " clip"}`;
    return raw || "Primary recording";
  }
  return String(vs.label || vs.labelEn || "初次录屏");
};

export const roundLabel = (r?: Rec | null): string =>
  pick(r?.labelEn, r?.label);

export const actionBadge = (act?: Rec | null): string => {
  if (!act) return "";
  const zh = String(act.badge || "").trim();
  const en = String(act.badgeEn || "").trim();
  return isEn() ? en || BADGE_EN_FROM_ZH[zh] || zh : zh || en;
};

export const actionTitle = (act?: Rec | null): string => {
  if (!act) return "";
  return pick(act.actionTitleEn || act.titleEn, act.title);
};

export const actionAnnotationLabel = (act?: Rec | null): string => {
  const anno = act?.annotation;
  return pick(anno?.labelEn || act?.actionTitleEn || act?.titleEn, anno?.label || act?.title);
};

export const assertionPoint = (a?: Rec | null): string =>
  pick(a?.pointEn, a?.point);

export function assertionEvidence(a?: Rec | null): string {
  if (!a) return "";
  if (isEn()) {
    const en = String(a.evidenceEn ?? "").trim();
    if (en) return en;
    const raw = String(a.evidence ?? "").trim();
    if (raw === "断言通过") return "Assertion passed";
    if (raw === "未执行") return "Not executed";
    if (raw === "补跑通过") return "Retry passed";
    if (raw === "无法判定") return "Inconclusive";
    if (raw === "确认失败") return "Confirmed fail";
    if (raw.startsWith("复核改判通过：")) return `Override pass: ${raw.slice(7)}`;
    if (raw.startsWith("复核改判失败：")) return `Override fail: ${raw.slice(7)}`;
    return raw;
  }
  return String(a.evidence ?? a.evidenceEn ?? "").trim();
}

export function filmLabel(f?: Rec | null): string {
  if (!f) return "";
  if (isEn()) {
    if (f.labelEn) return String(f.labelEn);
    const raw = String(f.label || "").trim();
    if (FILM_EN_FROM_ZH[raw]) return FILM_EN_FROM_ZH[raw];
    const pM = raw.match(/^过程帧\s*#(\d+)$/);
    if (pM) return `Process frame #${pM[1]}`;
    const rM = raw.match(/^补跑帧\s*#(\d+)$/);
    if (rM) return `Retry frame #${rM[1]}`;
    return raw;
  }
  return String(f.label || f.labelEn || "");
}

export const piDispositionLabel = (disp?: string, fallback?: string): string => {
  const key = String(disp || "").trim().toLowerCase();
  return (isEn() ? PI_DISP_EN[key] : PI_DISP_ZH[key]) ?? (fallback || key);
};

export function piReviewStepTexts(pr: Rec): { step1: string; step2: string; step3: string } {
  return {
    step1: pick(pr.step1InitialEn, pr.step1_initial, L("Failed initial audit", "初审未通过")),
    step2: pick(pr.step2ActionEn, pr.step2_action, ""),
    step3: pick(pr.step3ResultEn, pr.step3_result || pr.reason, ""),
  };
}

export function verdictPillInfo(meta: Rec): [string, string] {
  const out = String(meta.outcome || (meta.ok ? "pass" : "fail")).toLowerCase();
  if (out === "inconclusive") {
    const n = Number(meta.inconclusive_count || 0);
    return ["is-inconclusive", n > 0 ? L(`? Inconclusive (${n})`, `无法判定 (${n})`) : L("? Inconclusive", "无法判定")];
  }
  if ((meta.failed_assertions || 0) > 0 || !meta.ok) {
    return ["is-fail", meta.failed_assertions > 0 ? L(`✕ Failed · ${meta.failed_assertions}`, `✕ 未通过 · ${meta.failed_assertions} 项失败`) : L("✕ Failed", "✕ 未通过")];
  }
  if (isEn() && meta.verdictLabelEn) return ["is-pass", String(meta.verdictLabelEn)];
  if (meta.retried_passed_count > 0) return ["is-pass", L(`✓ All passed (${meta.retried_passed_count} retried)`, `✓ 全部通过（含 ${meta.retried_passed_count} 项补跑）`)];
  if (meta.overridden_count > 0) return ["is-pass", L("✓ All passed (override)", "✓ 全部通过（含 Pi 复核改判）")];
  if (meta.confirmed_pass_count > 0) return ["is-pass", L("✓ All passed (confirmed)", "✓ 全部通过（Pi 复核确认）")];
  return ["is-pass", L("✓ All passed", "✓ 全部通过")];
}

export function resolveRunTitle(): string {
  const candidates = [metaTitle(M), M.goal, M.prompt, M.case_name];
  for (const c of candidates) {
    const t = String(c ?? "").trim();
    if (t && t.toLowerCase() !== "adhoc") return t;
  }
  const firstStage = ACTIVE_STAGES[0] ?? STAGES[0];
  const stageGoal = stageTitle(firstStage);
  if (stageGoal && !/^(?:阶段|Stage)\s+\d+$/i.test(stageGoal)) return stageGoal;
  const rid = String(M.run_id ?? "").trim();
  if (rid) {
    const m = rid.match(/^run-\d+-([0-9a-f]{6,})$/i);
    return m ? `run-…${m[1]}` : rid;
  }
  return L("Ad-hoc run", "即时任务");
}

export function localizeForensicsHtml(rawHtml: string): string {
  const en = isEn();
  let out = rawHtml.replace(
    /(<span\b[^>]*\bdata-i18n-en="([^"]*)"[^>]*\bdata-i18n-zh="([^"]*)"[^>]*>)[\s\S]*?(<\/span>)/g,
    (_, open: string, enTxt: string, zhTxt: string, close: string) => `${open}${en ? enTxt : zhTxt}${close}`,
  );
  if (en) {
    out = out
      .replace(/DevTool 失败取证/g, "DevTools Failure Forensics")
      .replace(/1:1 高清裁切复核（(\d+)）/g, "1:1 HD crop review ($1)")
      .replace(/1:1 高清裁切 #(\d+)/g, "1:1 HD crop #$1");
  }
  return out;
}

export function videoErrorMessage(code: string | null): { title: string; detail: string } {
  const title = L("Recording unavailable or failed to load", "录屏不可用或加载失败");
  switch (code) {
    case "aborted":
      return { title, detail: L("Playback loading was interrupted before completion.", "视频加载被中断，未能完成读取。") };
    case "network":
      return { title, detail: L("Network error while fetching the recording file.", "读取录屏文件时发生网络错误。") };
    case "decode":
      return { title, detail: L("The recording stream could not be decoded by this browser.", "当前浏览器无法解码该录屏文件。") };
    case "unsupported":
      return { title, detail: L("The recording format or path is unavailable.", "录屏路径不可用或格式不受支持。") };
    default:
      return { title, detail: L("Inspect keyframes or action overlays while retrying playback.", "可重试加载，或直接切换至断言帧/落点标注查看。") };
  }
}

export async function copyTextSafely(text: string): Promise<boolean> {
  if (
    typeof navigator !== "undefined"
    && typeof window !== "undefined"
    && window.isSecureContext
    && typeof navigator.clipboard?.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback for restricted contexts.
    }
  }
  if (typeof document === "undefined" || typeof document.execCommand !== "function") return false;
  const activeDialog = document.querySelector<HTMLElement>("dialog[open]");
  const host = activeDialog || document.body;
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.readOnly = true;
  ta.setAttribute("aria-hidden", "true");
  ta.style.cssText = "position:fixed;top:0;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;";
  host.appendChild(ta);
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    return Boolean(document.execCommand("copy"));
  } catch {
    return false;
  } finally {
    ta.remove();
    prevFocus?.focus?.({ preventScroll: true });
  }
}
